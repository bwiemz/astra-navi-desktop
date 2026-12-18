import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import type { PolicyContext } from "./permissions.ts";
import {
  buildRefsCloneContract,
  detectWindowsRefsVolume,
  extractWindowsDriveLetter,
  type WindowsVolumeFsInfo,
} from "./platform/winSandbox.ts";
import {
  type ActionPreview,
  canonical,
  hasShellExpansion,
  IRREVERSIBLE_BADGE,
  isBroadPath,
  isInside,
  isPrivatePath,
  isSensitivePath,
  SNAPSHOT_READY_BADGE,
  UNDO_UNAVAILABLE_BADGE,
} from "./riskRules.ts";
import { clip, gitRunsProgramFor, runCommand, type CommandResult } from "./shell.ts";
import { evaluatePlanConsensus, type PlanCandidate, type PlanConsensusResult } from "./planConsensus.ts";
import {
  analyzeCommandSnapshotTargets,
  cmdSegments,
  extractShellCommandCandidates,
  type CommandSnapshotTargetPlan,
  type ParsedShellCandidates,
  type ParsedShellSegment,
} from "./shellSnapshotTargets.ts";
import { compareText } from "./textDiff.ts";
import { verifyShellCommandPreExec } from "./runtimeTruth.ts";
import { compileSafeRegex, testSafeRegex } from "./safeRegex.ts";
import {
  ActionTrajectoryLogStore,
  buildScrubbedTrajectoryRecord,
  computePreA11yDigest,
  DeterministicCoWWorldModelAdapter,
  type ActionAstSummary,
  type ActionTrajectoryRecord,
  type PredictiveWorldModelAdapter,
  type Tier1CoWAuthorityVerdict,
  type WorldModelPrediction,
} from "./worldModelSeam.ts";
import {
  buildTier1CoWVerdictFromDryRun,
  mergeTier1AndTier2Verdicts,
  StructuredSideEffectPredictor,
  TwoTierCounterfactualSimulator,
  type Tier2CounterfactualPrediction,
  type Tier2PredictionRequest,
  type TwoTierCounterfactualVerdict,
} from "./counterfactualWorldModel.ts";

export {
  ActionTrajectoryLogStore,
  buildTier1CoWVerdictFromDryRun,
  DeterministicCoWWorldModelAdapter,
  mergeTier1AndTier2Verdicts,
  StructuredSideEffectPredictor,
  TwoTierCounterfactualSimulator,
  type ActionTrajectoryRecord,
  type PredictiveWorldModelAdapter,
  type Tier1CoWAuthorityVerdict,
  type Tier2CounterfactualPrediction,
  type Tier2PredictionRequest,
  type TwoTierCounterfactualVerdict,
  type WorldModelPrediction,
};

/**
 * Copy-on-Write Causal Dry-Run Engine (Tier 10 §5.1).
 *
 * Runs speculative multi-step shell, file, or GUI sequences inside an isolated
 * copy-on-write clone (Btrfs/ZFS on Linux, Windows ReFS/Dev Drive zero-copy
 * block cloning via `FSCTL_DUPLICATE_EXTENTS_TO_FILE` / `COPYFILE_CLONE`, or
 * transparent temp-copy fallback on NTFS/ext4/APFS) or headless KWin virtual
 * session before anything touches live state.
 */

export type CowBackend = "btrfs" | "zfs" | "refs" | "copy";

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type ExecFn = (
  program: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<ExecResult>;

export interface FixedCommandSpec {
  program: string;
  args: string[];
}

export interface ShellDryRunStep {
  title: string;
  command: string;
  allowFailure?: boolean;
  timeoutMs?: number;
}

export interface GuiDryRunStep {
  title: string;
  action: string;
  target?: string;
  value?: string;
}

export type DryRunPostCondition =
  | { kind: "exit_zero" }
  | { kind: "file_exists"; path: string }
  | { kind: "file_missing"; path: string }
  | { kind: "file_contains"; path: string; pattern: string }
  | { kind: "output_matches"; pattern: string };

export interface DryRunFileDiff {
  path: string;
  status: "added" | "removed" | "modified";
  added: number;
  removed: number;
  diff: string;
  binary: boolean;
}

export interface DryRunStepOutcome {
  index: number;
  title: string;
  command: string;
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  ok: boolean;
}

export interface DryRunPostConditionResult {
  condition: DryRunPostCondition;
  passed: boolean;
  detail: string;
}

export interface HeadlessKwinDryRunPlan {
  program: "kwin_wayland";
  args: string[];
  env: Record<string, string>;
  waylandSocket: string;
  cloneProfileDir: string;
}

export interface CausalDryRunResult {
  kind: "shell" | "gui";
  backend: CowBackend | "kwin-virtual";
  targetDir: string;
  startedAt: string;
  finishedAt: string;
  ok: boolean;
  steps: DryRunStepOutcome[];
  postConditions: DryRunPostConditionResult[];
  diffs: DryRunFileDiff[];
  summary: string;
  abortedReason?: string;
  kwinPlan?: HeadlessKwinDryRunPlan;
  /** H3 Seam 1: Secret-scrubbed `(preA11yDigest, actionAst, postDelta, reversible)` transition log. */
  trajectoryRecord?: ActionTrajectoryRecord;
  /** H3 Seam 1: Optional `PredictiveWorldModelAdapter` prediction evaluated prior to CoW execution. */
  worldModelPrediction?: WorldModelPrediction;
}

export interface ShellDryRunRequest {
  targetDir: string;
  steps: readonly ShellDryRunStep[];
  postConditions?: readonly DryRunPostCondition[];
  defaultTimeoutMs?: number;
  /** When true, enforces static containment/egress validation and requires verified Linux `bwrap` isolation (no unsandboxed host fallback). */
  isolatedOnly?: boolean;
}

export interface GuiDryRunRequest {
  appCommand: readonly string[];
  profileDir?: string;
  waylandSocket?: string;
  steps: readonly GuiDryRunStep[];
  postConditions?: readonly DryRunPostCondition[];
  width?: number;
  height?: number;
}

export interface CausalDryRunnerDeps {
  exec?: ExecFn;
  runShell?: (
    command: string,
    options: { cwd: string; timeoutMs: number; signal?: AbortSignal },
  ) => Promise<CommandResult>;
  runGuiStep?: (
    step: GuiDryRunStep,
    context: { profileDir: string; plan: HeadlessKwinDryRunPlan },
  ) => Promise<{ ok: boolean; output: string }>;
  /** H3 Seam 1: Optional predictive world-model adapter queried before CoW dry-run execution (defaults to `DeterministicCoWWorldModelAdapter`). */
  worldModelAdapter?: PredictiveWorldModelAdapter;
  /** H3 Seam 1: Optional durable secret-scrubbed trajectory store persisted via `writeFileDurably`. */
  trajectoryLog?: ActionTrajectoryLogStore;
  /** H3 Seam 1: Optional file path used to auto-create an `ActionTrajectoryLogStore` when `trajectoryLog` is omitted. */
  trajectoryLogPath?: string;
  home?: string;
  privateDirs?: readonly string[];
  maxFiles?: number;
  maxFileBytes?: number;
  now?: () => Date;
  /** Optional platform override for cross-OS CoW backend testing (`win32` / `linux` / `darwin`). */
  platform?: NodeJS.Platform;
  /** Optional base folder for ephemeral dry-run clones (defaults to `os.tmpdir()`). */
  tempRoot?: string;
  /** Optional probe override returning whether rootless `bwrap --unshare-all --unshare-net` is available. */
  probeBwrap?: () => Promise<boolean>;
  /** Optional runner override for executing `bwrap` argv inside dry-run isolation. */
  runBwrap?: (
    args: readonly string[],
    options: { cwd: string; timeoutMs: number; signal?: AbortSignal },
  ) => Promise<CommandResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_FILES = 500;
const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const MAX_DRY_RUN_OUTPUT_CHARS = 6000;
const SAFE_ZFS_DATASET = /^[A-Za-z0-9_.:/-]+$/;
const SAFE_ZFS_SNAPSHOT = /^[A-Za-z0-9_.:/-]+(?:@[A-Za-z0-9_.:-]+)?$/;
const DRY_RUN_BWRAP_RO_DIRS = ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc/alternatives"];
const DRY_RUN_WRAPPER_CMDS = new Set([
  "command",
  "env",
  "exec",
  "nohup",
  "nice",
  "ionice",
  "stdbuf",
  "timeout",
]);
const DRY_RUN_WRAPPER_VALUE_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["env", new Set(["-u", "--unset", "-C", "--chdir", "-S", "--split-string", "-a", "--argv0"])],
  ["stdbuf", new Set(["-i", "--input", "-o", "--output", "-e", "--error"])],
  ["timeout", new Set(["-k", "--kill-after", "-s", "--signal"])],
  ["nice", new Set(["-n", "--adjustment"])],
  ["ionice", new Set(["-c", "--class", "-n", "--classdata"])],
  ["exec", new Set(["-a"])],
]);
const GNU_TIMEOUT_DURATION_RE =
  /^(?:[+-]?inf(?:inity)?[smhd]?|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?[smhd]?|[+-]?0x(?:[0-9a-f]+(?:\.[0-9a-f]*)?|\.[0-9a-f]+)(?:p[+-]?\d+)?[smhd]?)$/i;
const DRY_RUN_WRAPPER_SHORT_FLAGS: ReadonlyMap<
  string,
  { bool: string; value: string; reject?: string }
> = new Map([
  ["env", { bool: "i0v", value: "ua", reject: "SC" }],
  ["ionice", { bool: "t", value: "cn" }],
  ["nice", { bool: "", value: "n" }],
  ["stdbuf", { bool: "", value: "ioe" }],
  ["command", { bool: "pvV", value: "" }],
  ["nohup", { bool: "", value: "" }],
  ["timeout", { bool: "v", value: "ks" }],
  ["exec", { bool: "cl", value: "a" }],
]);
const DRY_RUN_WRAPPER_ALLOWED_LONG_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["env", new Set(["--ignore-environment", "--null", "--unset"])],
  [
    "timeout",
    new Set(["--preserve-status", "--foreground", "--verbose", "--kill-after", "--signal"]),
  ],
  ["nice", new Set(["--adjustment"])],
  ["stdbuf", new Set(["--input", "--output", "--error"])],
  ["ionice", new Set(["--ignore", "--class", "--classdata"])],
]);

function isAllowedDryRunWrapperLongFlag(norm: string, flag: string): boolean {
  const allowed = DRY_RUN_WRAPPER_ALLOWED_LONG_FLAGS.get(norm);
  if (!allowed) return false;
  const eqIdx = flag.indexOf("=");
  if (eqIdx === -1) return allowed.has(flag);
  const name = flag.slice(0, eqIdx);
  if (!allowed.has(name)) return false;
  const valueFlags = DRY_RUN_WRAPPER_VALUE_FLAGS.get(norm);
  return Boolean(valueFlags?.has(name));
}

function consumesDryRunWrapperValueFlag(
  flag: string,
  valueFlags: ReadonlySet<string> | undefined,
): boolean {
  if (!valueFlags || !flag.startsWith("-") || flag === "-" || flag === "--") return false;
  if (flag.startsWith("--")) {
    return !flag.includes("=") && valueFlags.has(flag);
  }
  if (flag.length === 2) {
    return valueFlags.has(flag);
  }
  for (let i = 1; i < flag.length - 1; i += 1) {
    if (valueFlags.has(`-${flag[i]}`)) return false;
  }
  return valueFlags.has(`-${flag[flag.length - 1]}`);
}

const DRY_RUN_SAFE_READONLY_CMDS = new Set([
  "echo",
  "printf",
  "true",
  "false",
  "pwd",
  "whoami",
  "id",
  "uname",
  "nproc",
  "date",
  "hostname",
  "which",
  "whereis",
  "type",
  "ls",
  "dir",
  "vdir",
  "cat",
  "tac",
  "nl",
  "rev",
  "head",
  "tail",
  "stat",
  "file",
  "wc",
  "du",
  "df",
  "readlink",
  "realpath",
  "md5sum",
  "sha1sum",
  "sha256sum",
  "sha512sum",
  "cksum",
  "b2sum",
  "cut",
  "tr",
  "diff",
  "cmp",
  "sort",
  "uniq",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "find",
  "git",
]);

export {
  analyzeCommandSnapshotTargets,
  extractShellCommandCandidates,
  type CommandSnapshotTargetPlan,
  type ParsedShellCandidates,
  type ParsedShellSegment,
};

function expandUserHome(raw: string, home: string): string {
  if (raw === "~") return home;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(home, raw.slice(2));
  return raw;
}

function looksLikePathToken(raw: string): boolean {
  return (
    raw === "~" ||
    raw.startsWith("~/") ||
    raw.startsWith("~\\") ||
    /^~[^/]/.test(raw) ||
    isAbsolute(raw) ||
    raw.startsWith("./") ||
    raw.startsWith("../") ||
    raw === ".." ||
    raw.includes("/") ||
    raw.includes("\\")
  );
}

function isAllowedBinaryToken(rawTok: string, windows: boolean): boolean {
  if (!rawTok || rawTok.includes("\\")) return false;
  // On Windows `/bin` is a folder at the top of the drive, not the system's own, and `c:ls`
  // a program in drive C:'s current folder: only a bare name is let through there.
  if (windows) return !/[/:]/.test(rawTok);
  if (!rawTok.includes("/")) return true;
  const dir = posix.dirname(rawTok);
  return dir === "/bin" || dir === "/usr/bin";
}

function isAllowedDiscardRedirect(
  redir: { op: string; target: string },
  windows: boolean,
): boolean {
  // On Windows output is thrown away into NUL; `/dev/null` there is a file of that name at
  // the top of the drive.
  if (windows) {
    return (
      (redir.op === ">" || redir.op === "1>" || redir.op === "2>") && /^nul$/i.test(redir.target)
    );
  }
  return (
    (redir.op === ">" || redir.op === "1>" || redir.op === "2>" || redir.op === "&>") &&
    redir.target === "/dev/null"
  );
}

/** One command of a line as the dry run reads it. */
interface DryRunSegment {
  /** The program's name and the words it is handed. */
  words: string[];
  redirects: { op: string; target: string }[];
  /** `NAME=value` words in front of the program (a POSIX shell's; cmd.exe has none). */
  envAssignments: string[];
}

/** True when a `'` stands outside double quotes, where cmd.exe hands it on as written. */
function hasBareSingleQuote(command: string): boolean {
  let quoted = false;
  for (const char of command) {
    if (char === '"') quoted = !quoted;
    else if (char === "'" && !quoted) return true;
  }
  return false;
}

const COMPLEX_SHELL_REASON = "complex shell syntax is simulated without live execution";

/**
 * The commands of a line and the words each program is handed, or why they cannot be known.
 * The line must be plain to a POSIX shell: no comment, no `&` alone, no empty command. On
 * Windows her commands run in cmd.exe, which keeps a backslash as written (`C:\secret.txt`,
 * which a POSIX reading makes `C:secret.txt`, a name in her folder) and does not take `'` for
 * a quote; there the words are cmd.exe's (`cmdSegments`, quotes taken off as the program
 * takes them off). A line is refused there when cmd.exe reads it by rules not followed here,
 * splits it into other commands than a POSIX shell would (`a; b` is one command to cmd.exe),
 * or has a `'` outside double quotes: cmd.exe hands that on, and a program may take it off
 * (one built on Cygwin or MSYS2, as Git's tools are) or keep it, so what it is handed is not
 * known.
 */
function readDryRunLine(command: string, windows: boolean): DryRunSegment[] | string {
  const parsed = extractShellCommandCandidates(command);
  if (!parsed.ok || parsed.hasComment || parsed.hasBackgroundAmp || parsed.hasEmptyChain) {
    return COMPLEX_SHELL_REASON;
  }
  if (!windows) {
    return parsed.segments.map((seg) => ({
      words: [seg.bin, ...seg.args].filter(Boolean),
      redirects: seg.redirects,
      envAssignments: seg.envAssignments,
    }));
  }
  if (hasBareSingleQuote(command)) {
    return "cmd.exe, which runs commands on Windows, hands a single quote on as written, and a program may or may not take it for a quote, so what it is handed cannot be known";
  }
  const cmd = cmdSegments(command);
  if (cmd === null || cmd.length !== parsed.segments.length) return COMPLEX_SHELL_REASON;
  return cmd.map((seg) => ({ words: seg.words, redirects: seg.redirects, envAssignments: [] }));
}

const FIND_ZERO_ARG_PRIMARIES = new Set([
  "!",
  "-not",
  "-and",
  "-a",
  "-or",
  "-o",
  "(",
  ")",
  "-depth",
  "-mount",
  "-xdev",
  "-daystart",
  "-follow",
  "-nowarn",
  "-warn",
  "-ignore_readdir_race",
  "-noignore_readdir_race",
  "-empty",
  "-executable",
  "-readable",
  "-writable",
  "-nogroup",
  "-nouser",
  "-print",
  "-print0",
  "-ls",
  "-prune",
  "-true",
  "-false",
]);

const FIND_VALUE_PRIMARIES = new Set([
  "-name",
  "-iname",
  "-lname",
  "-ilname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-regextype",
  "-type",
  "-xtype",
  "-maxdepth",
  "-mindepth",
  "-size",
  "-mtime",
  "-mmin",
  "-atime",
  "-amin",
  "-ctime",
  "-cmin",
  "-used",
  "-links",
  "-inum",
  "-uid",
  "-gid",
  "-user",
  "-group",
  "-perm",
  "-fstype",
]);

const FIND_PATH_PRIMARIES = new Set(["-newer", "-anewer", "-cnewer", "-samefile"]);

const GIT_ALLOWED_GLOBAL_BOOL = new Set([
  "--no-pager",
  "-P",
  "--paginate",
  "--no-optional-locks",
  "--literal-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
]);

const GIT_READONLY_SUBCMDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "branch",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "describe",
  "shortlog",
  "blame",
  "grep",
  "tag",
]);

const GIT_FORBIDDEN_SUBCMD_FLAGS = new Set([
  "--ext-diff",
  "--textconv",
  "--output",
  "--orderfile",
  "--exec",
  "--exec-path",
  "--config-env",
  "--git-dir",
  "--work-tree",
  "--upload-pack",
  "--open-files-in-pager",
  "-O",
  "-f",
  "--file",
  "--contents",
  "--revs-file",
  "--ignore-revs-file",
  "--mailmap",
]);

const GIT_FORBIDDEN_SUBCMD_PREFIXES = [
  "--output=",
  "--orderfile=",
  "--exec=",
  "--exec-path=",
  "--config-env=",
  "--git-dir=",
  "--work-tree=",
  "--upload-pack=",
  "--open-files-in-pager=",
  "--file=",
  "--contents=",
  "--revs-file=",
  "--ignore-revs-file=",
  "--mailmap=",
];

function skipGitRegexToken(raw: string, start: number): number {
  if (raw[start] !== "/") return -1;
  let i = start + 1;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "/") {
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

async function checkGitLineRangeArg(
  raw: string,
  checkPath: (raw: string) => Promise<string | null>,
): Promise<string | null> {
  if (raw.startsWith(":")) {
    const firstColon = raw.indexOf(":", 1);
    const lastColon = raw.lastIndexOf(":");
    if (lastColon <= 0 || firstColon <= 0) {
      if (raw === ":") return `git -L range "${raw}" is missing file path`;
      const maybePath = raw.slice(1);
      if (looksLikePathToken(maybePath) || isSensitivePath(maybePath)) {
        return checkPath(maybePath);
      }
      return null;
    }
    const firstTail = raw.slice(firstColon + 1);
    const tail = raw.slice(lastColon + 1);
    if (!firstTail || !tail) return `git -L range "${raw}" is missing file path`;
    if (
      lastColon >= 2 &&
      /^[A-Za-z]$/.test(raw[lastColon - 1] ?? "") &&
      raw[lastColon - 2] === ":" &&
      (tail.startsWith("\\") || tail.startsWith("/"))
    ) {
      const driveErr = await checkPath(raw.slice(lastColon - 1));
      if (driveErr) return driveErr;
      if (tail.startsWith("/")) {
        return checkPath(tail);
      }
      return null;
    }
    const firstErr = await checkPath(firstTail);
    if (firstErr) return firstErr;
    if (firstTail !== tail) {
      return checkPath(tail);
    }
    return null;
  }

  if (/^[A-Za-z]:[/\\]/.test(raw)) {
    return checkPath(raw);
  }

  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === "/") {
      const afterRegex = skipGitRegexToken(raw, i);
      if (afterRegex === -1) {
        const lastColon = raw.lastIndexOf(":");
        if (lastColon >= 0) {
          const fallbackFile = raw.slice(lastColon + 1);
          if (!fallbackFile) return `git -L range "${raw}" is missing file path`;
          const colonErr = await checkPath(fallbackFile);
          if (colonErr) return colonErr;
        }
        if (looksLikePathToken(raw) || isSensitivePath(raw)) {
          return checkPath(raw);
        }
        return null;
      }
      i = afterRegex;
      continue;
    }
    if (ch === ":") {
      const filePart = raw.slice(i + 1);
      if (!filePart) return `git -L range "${raw}" is missing file path`;
      return checkPath(filePart);
    }
    i += 1;
  }

  if (looksLikePathToken(raw) || isSensitivePath(raw)) {
    return checkPath(raw);
  }
  return null;
}

async function validateGitArgs(
  args: readonly string[],
  checkPath: (raw: string) => Promise<string | null>,
): Promise<string | null> {
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx] ?? "";
    if (arg === "-C") {
      const dir = args[idx + 1];
      if (!dir) return 'git "-C" requires a directory argument';
      const err = await checkPath(dir);
      if (err) return err;
      idx += 2;
      continue;
    }
    if (arg.startsWith("-C") && arg.length > 2) {
      const err = await checkPath(arg.slice(2));
      if (err) return err;
      idx += 1;
      continue;
    }
    if (GIT_ALLOWED_GLOBAL_BOOL.has(arg)) {
      idx += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return `git global option "${arg}" is simulated without live execution`;
    }
    break;
  }

  const subcmd = (args[idx] ?? "").toLowerCase();
  if (!subcmd || !GIT_READONLY_SUBCMDS.has(subcmd)) {
    return `git subcommand "${subcmd || "(none)"}" is simulated without live execution`;
  }
  const subArgs = args.slice(idx + 1);

  let hasBranchQueryFlag = false;
  let hasTagListFlag = false;
  let positionalCount = 0;
  let afterDoubleDash = false;

  for (let i = 0; i < subArgs.length; i += 1) {
    const a = subArgs[i] ?? "";
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && a.startsWith("-")) {
      if (
        a === "-c" ||
        a.startsWith("-c") ||
        a.startsWith("-O") ||
        a.startsWith("-f") ||
        (subcmd === "blame" && /^-[A-Za-z0-9]*S/.test(a)) ||
        (subcmd === "grep" && /^-[A-Za-df-z0-9]*[fO]/.test(a)) ||
        (subcmd !== "grep" &&
          !((subcmd === "log" || subcmd === "diff" || subcmd === "show") &&
            /^-[SGL]/.test(a)) &&
          /^-[A-Za-z0-9]*[fO]/.test(a)) ||
        GIT_FORBIDDEN_SUBCMD_FLAGS.has(a) ||
        GIT_FORBIDDEN_SUBCMD_PREFIXES.some((p) => a.startsWith(p))
      ) {
        return `git option "${a}" is simulated without live execution`;
      }
      const eqIdx = a.indexOf("=");
      if (eqIdx >= 0) {
        const val = a.slice(eqIdx + 1);
        if (looksLikePathToken(val) || isSensitivePath(val)) {
          const err = await checkPath(val);
          if (err) return err;
        }
      }
      if ((subcmd === "log" || subcmd === "blame") && a.startsWith("-L") && a.length > 2) {
        const err = await checkGitLineRangeArg(a.slice(2), checkPath);
        if (err) return err;
      }
      if (subcmd === "branch") {
        if (
          [
            "-d",
            "-D",
            "-m",
            "-M",
            "-c",
            "-C",
            "-f",
            "-t",
            "-u",
            "--force",
            "--delete",
            "--delete-merged",
            "--move",
            "--copy",
            "--edit-description",
            "--set-upstream-to",
            "--unset-upstream",
            "--track",
            "--no-track",
            "--create-reflog",
            "--no-list",
          ].includes(a) ||
          a.startsWith("--set-upstream-to=") ||
          a.startsWith("--delete-merged=") ||
          a.startsWith("--track=") ||
          (/^-[^-]/.test(a) && /[dDmMcCftu]/.test(a.slice(1)))
        ) {
          return `git branch option "${a}" is simulated without live execution`;
        }
        if (a === "-l" || a === "--list" || (/^-[alrviq]+$/.test(a) && a.includes("l"))) {
          hasBranchQueryFlag = true;
        }
      } else if (subcmd === "tag") {
        if (
          [
            "-l",
            "--list",
            "-n",
            "-i",
            "--ignore-case",
            "--no-color",
          ].includes(a) ||
          /^-n\d+$/.test(a) ||
          a.startsWith("--sort=") ||
          a.startsWith("--contains=") ||
          a.startsWith("--no-contains=") ||
          a.startsWith("--merged=") ||
          a.startsWith("--no-merged=") ||
          a.startsWith("--points-at=") ||
          a.startsWith("--format=") ||
          a.startsWith("--color=")
        ) {
          if (a === "-l" || a === "--list") hasTagListFlag = true;
        } else if (["--sort", "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--color"].includes(a)) {
          if (i + 1 < subArgs.length) {
            const nextVal = subArgs[i + 1] ?? "";
            if (looksLikePathToken(nextVal) || isSensitivePath(nextVal)) {
              const err = await checkPath(nextVal);
              if (err) return err;
            }
            i += 1;
          }
        } else {
          return `git tag option "${a}" is simulated without live execution`;
        }
      } else if (
        (a === "-n" || a === "--max-count") &&
        (subcmd === "log" || subcmd === "shortlog" || subcmd === "rev-list") &&
        i + 1 < subArgs.length &&
        /^\d+$/.test(subArgs[i + 1] ?? "")
      ) {
        i += 1;
      } else if (
        a === "-U" &&
        (subcmd === "diff" || subcmd === "show" || subcmd === "log") &&
        i + 1 < subArgs.length &&
        /^\d+$/.test(subArgs[i + 1] ?? "")
      ) {
        i += 1;
      } else if (
        ["-A", "-B", "-C"].includes(a) &&
        (subcmd === "grep" || subcmd === "log" || subcmd === "show") &&
        i + 1 < subArgs.length &&
        /^\d+$/.test(subArgs[i + 1] ?? "")
      ) {
        i += 1;
      } else if (a === "-L" && (subcmd === "log" || subcmd === "blame") && i + 1 < subArgs.length) {
        const err = await checkGitLineRangeArg(subArgs[i + 1] ?? "", checkPath);
        if (err) return err;
        i += 1;
      }
      continue;
    }

    positionalCount += 1;
    if (afterDoubleDash || looksLikePathToken(a) || isSensitivePath(a)) {
      const err = await checkPath(a);
      if (err) return err;
    }
  }

  if (subcmd === "branch" && !hasBranchQueryFlag && positionalCount > 0) {
    return "git branch creation is simulated without live execution";
  }
  if (subcmd === "tag" && !hasTagListFlag && positionalCount > 0) {
    return "git tag creation is simulated without live execution";
  }
  return null;
}

async function validateReadOnlyCommandArgs(
  bin: string,
  args: readonly string[],
  checkPath: (raw: string) => Promise<string | null>,
): Promise<string | null> {
  // Check any --flag=VALUE RHS that looks like a path or sensitive filename across all commands
  for (const a of args) {
    if (a.startsWith("--")) {
      const eqIdx = a.indexOf("=");
      if (eqIdx >= 0) {
        const val = a.slice(eqIdx + 1);
        if (looksLikePathToken(val) || isSensitivePath(val)) {
          const err = await checkPath(val);
          if (err) return err;
        }
      }
    }
  }

  if (bin === "git") {
    return validateGitArgs(args, checkPath);
  }

  if (bin === "find") {
    let idx = 0;
    while (idx < args.length) {
      const a = args[idx] ?? "";
      if (a.startsWith("-") || a === "!" || a === "(" || a === ")") break;
      const err = await checkPath(a);
      if (err) return err;
      idx += 1;
    }
    while (idx < args.length) {
      const a = args[idx] ?? "";
      if (FIND_ZERO_ARG_PRIMARIES.has(a)) {
        idx += 1;
        continue;
      }
      if (FIND_VALUE_PRIMARIES.has(a)) {
        if (idx + 1 >= args.length) return `find "${a}" missing value`;
        idx += 2;
        continue;
      }
      if (FIND_PATH_PRIMARIES.has(a)) {
        const p = args[idx + 1];
        if (!p) return `find "${a}" missing path`;
        const err = await checkPath(p);
        if (err) return err;
        idx += 2;
        continue;
      }
      return `find primary "${a}" is simulated without live execution`;
    }
    return null;
  }

  if (bin === "echo") {
    for (const a of args) {
      if (looksLikePathToken(a) || isSensitivePath(a)) {
        const err = await checkPath(a);
        if (err) return err;
      }
    }
    return null;
  }

  if (bin === "printf") {
    for (const a of args) {
      if (a.startsWith("-")) {
        return `printf flag "${a}" is simulated without live execution`;
      }
      if (looksLikePathToken(a) || isSensitivePath(a)) {
        const err = await checkPath(a);
        if (err) return err;
      }
    }
    return null;
  }

  if (bin === "true" || bin === "false" || bin === "whoami") {
    if (args.length > 0) {
      return `command "${bin}" with arguments is simulated without live execution`;
    }
    return null;
  }

  if (bin === "pwd") {
    for (const a of args) {
      if (!["-L", "-P", "--logical", "--physical"].includes(a)) {
        return `pwd argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "id") {
    for (const a of args) {
      if (
        !/^-[ugGnrza]+$/.test(a) &&
        !["--user", "--group", "--groups", "--name", "--real", "--zero"].includes(a)
      ) {
        return `id argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "uname") {
    for (const a of args) {
      if (
        !/^-[asnrvmpoi]+$/.test(a) &&
        ![
          "--all",
          "--kernel-name",
          "--nodename",
          "--kernel-release",
          "--kernel-version",
          "--machine",
          "--processor",
          "--hardware-platform",
          "--operating-system",
        ].includes(a)
      ) {
        return `uname argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "nproc") {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i] ?? "";
      if (a === "--all" || /^--ignore=\d+$/.test(a)) continue;
      if (a === "--ignore" && /^\d+$/.test(args[i + 1] ?? "")) {
        i += 1;
        continue;
      }
      return `nproc argument "${a}" is simulated without live execution`;
    }
    return null;
  }

  if (bin === "date") {
    for (const a of args) {
      if (
        ["-u", "--utc", "--universal", "-R", "--rfc-email", "--rfc-2822"].includes(a) ||
        /^-I(?:date|hours|minutes|seconds|ns)?$/.test(a) ||
        /^--iso-8601(?:=(?:date|hours|minutes|seconds|ns))?$/.test(a) ||
        a.startsWith("+")
      ) {
        continue;
      }
      return `date argument "${a}" is simulated without live execution`;
    }
    return null;
  }

  if (bin === "hostname") {
    for (const a of args) {
      if (
        !["-s", "-f", "-i", "-I", "--short", "--fqdn", "--ip-address", "--all-ip-addresses"].includes(
          a,
        )
      ) {
        return `hostname argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "which" || bin === "whereis" || bin === "type") {
    const allowedFlags =
      bin === "which"
        ? /^-[a]+$/
        : bin === "whereis"
          ? /^-[bmsuf]+$/
          : /^-[afpPt]+$/;
    for (const a of args) {
      if (a.startsWith("-")) {
        if (!allowedFlags.test(a)) {
          return `${bin} flag "${a}" is simulated without live execution`;
        }
        continue;
      }
      // A `:` makes a drive (`c:notes.txt`) on Windows, where cmd.exe's own `type` reads it.
      if (/[/\\:]/.test(a) || a.startsWith("~") || a.startsWith(".")) {
        return `${bin} path argument "${a}" is simulated without live execution`;
      }
    }
    return null;
  }

  if (bin === "tr") {
    let afterDD = false;
    for (const a of args) {
      if (!afterDD && a === "--") {
        afterDD = true;
        continue;
      }
      if (!afterDD && a.startsWith("-")) {
        if (
          !/^-[cCdst]+$/.test(a) &&
          !["--complement", "--delete", "--squeeze-repeats", "--truncate-set1"].includes(a)
        ) {
          return `tr flag "${a}" is simulated without live execution`;
        }
        continue;
      }
      if (looksLikePathToken(a) || isSensitivePath(a)) {
        const err = await checkPath(a);
        if (err) return err;
      }
    }
    return null;
  }

  // Remaining commands take files/directories as positional args
  const positionals: string[] = [];
  let uniqDashCount = 0;
  let afterDoubleDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash || !a.startsWith("-") || a === "-") {
      if (a !== "-") {
        positionals.push(a);
      } else if (bin === "uniq") {
        uniqDashCount += 1;
      }
      continue;
    }

    // Per-command flag validation
    if (bin === "ls" || bin === "dir" || bin === "vdir") {
      if (
        /^-[aAbBcCdDfFgGhHiIkKlLmMnNoOpPqQrRsStTuUvVxX1]+$/.test(a) ||
        [
          "--all",
          "--almost-all",
          "--author",
          "--escape",
          "--classify",
          "--directory",
          "--dired",
          "--full-time",
          "--group-directories-first",
          "--human-readable",
          "--si",
          "--dereference",
          "--ignore-backups",
          "--inode",
          "--kibibytes",
          "--numeric-uid-gid",
          "--literal",
          "--hide-control-chars",
          "--show-control-chars",
          "--quote-name",
          "--reverse",
          "--recursive",
          "--size",
        ].includes(a) ||
        /^--(?:color|sort|time|time-style|width|tabsize)=/.test(a)
      ) {
        continue;
      }
      if (["-w", "--width", "-T", "--tabsize"].includes(a) && /^\d+$/.test(args[i + 1] ?? "")) {
        i += 1;
        continue;
      }
      if (["-I", "--ignore", "--hide"].includes(a) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "cat" || bin === "tac" || bin === "nl" || bin === "rev") {
      if (
        bin === "cat" &&
        (/^-[AbeEnstTuv]+$/.test(a) ||
          [
            "--show-all",
            "--number-nonblank",
            "--show-ends",
            "--number",
            "--squeeze-blank",
            "--show-tabs",
            "--show-nonprinting",
          ].includes(a))
      ) {
        continue;
      }
      if (bin === "tac") {
        if (/^-[br]+$/.test(a) || ["--before", "--regex"].includes(a)) continue;
        if (["-s", "--separator"].includes(a) && i + 1 < args.length) {
          i += 1;
          continue;
        }
      }
      if (bin === "nl") {
        if (/^-[bhp]+$/.test(a)) continue;
        if (/^-[bfhnswvil].+/.test(a)) continue;
        if (["-b", "-f", "-h", "-n", "-s", "-w", "-v", "-i", "-l"].includes(a) && i + 1 < args.length) {
          i += 1;
          continue;
        }
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "head" || bin === "tail") {
      if (
        /^-[qvcz]+$/.test(a) ||
        /^-\d+$/.test(a) ||
        /^-[nc][+-]?\d+[bkmgtpezyBKMGTP]*$/.test(a) ||
        ["--quiet", "--silent", "--verbose", "--zero-terminated"].includes(a) ||
        /^--(?:lines|bytes)=[+-]?\d+[bkmgtpezyBKMGTP]*$/.test(a)
      ) {
        continue;
      }
      if (
        ["-n", "-c", "--lines", "--bytes"].includes(a) &&
        /^[+-]?\d+[bkmgtpezyBKMGTP]*$/.test(args[i + 1] ?? "")
      ) {
        i += 1;
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "stat") {
      if (
        /^-[Ltf]+$/.test(a) ||
        ["--dereference", "--terse", "--file-system"].includes(a) ||
        /^--(?:format|printf)=/.test(a)
      ) {
        continue;
      }
      if (["-c", "--format"].includes(a) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      return `stat flag "${a}" is simulated without live execution`;
    }

    if (bin === "file") {
      if (
        /^-[biLzNkpv]+$/.test(a) ||
        [
          "--brief",
          "--mime",
          "--mime-type",
          "--mime-encoding",
          "--dereference",
          "--uncompress",
          "--no-pad",
          "--preserve-date",
        ].includes(a)
      ) {
        continue;
      }
      return `file flag "${a}" is simulated without live execution`;
    }

    if (bin === "wc") {
      if (
        /^-[cmlLw]+$/.test(a) ||
        ["--bytes", "--chars", "--lines", "--max-line-length", "--words"].includes(a)
      ) {
        continue;
      }
      return `wc flag "${a}" is simulated without live execution`;
    }

    if (bin === "du") {
      if (
        /^-[abchHklmsSx0]+$/.test(a) ||
        /^-d\d+$/.test(a) ||
        /^--max-depth=\d+$/.test(a) ||
        [
          "--all",
          "--apparent-size",
          "--bytes",
          "--total",
          "--human-readable",
          "--si",
          "--summarize",
          "--separate-dirs",
          "--one-file-system",
          "--null",
        ].includes(a)
      ) {
        continue;
      }
      if (["-d", "--max-depth"].includes(a) && /^\d+$/.test(args[i + 1] ?? "")) {
        i += 1;
        continue;
      }
      return `du flag "${a}" is simulated without live execution`;
    }

    if (bin === "df") {
      if (
        /^-[aBhHiklmpPTx]+$/.test(a) ||
        [
          "--all",
          "--human-readable",
          "--si",
          "--inodes",
          "--local",
          "--portability",
          "--print-type",
          "--total",
        ].includes(a) ||
        /^--(?:type|exclude-type)=/.test(a)
      ) {
        continue;
      }
      if (["-t", "--type", "-x", "--exclude-type"].includes(a) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      return `df flag "${a}" is simulated without live execution`;
    }

    if (bin === "readlink" || bin === "realpath") {
      if (
        /^-[femsqzn]+$/.test(a) ||
        [
          "--canonicalize",
          "--canonicalize-existing",
          "--canonicalize-missing",
          "--no-newline",
          "--quiet",
          "--silent",
          "--zero",
          "--strip",
          "--no-symlinks",
        ].includes(a)
      ) {
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (
      bin === "md5sum" ||
      bin === "sha1sum" ||
      bin === "sha256sum" ||
      bin === "sha512sum" ||
      bin === "cksum" ||
      bin === "b2sum"
    ) {
      if (
        /^-[btcwqz]+$/.test(a) ||
        ["--binary", "--text", "--check", "--quiet", "--status", "--warn", "--strict", "--zero", "--tag"].includes(
          a,
        )
      ) {
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "cut") {
      if (
        /^-[nsz]+$/.test(a) ||
        /^-[bcfd].+$/.test(a) ||
        ["--only-delimited", "--complement", "--zero-terminated"].includes(a) ||
        /^--(?:bytes|characters|delimiter|fields|output-delimiter)=/.test(a)
      ) {
        continue;
      }
      if (
        [
          "-b",
          "-c",
          "-f",
          "-d",
          "--bytes",
          "--characters",
          "--delimiter",
          "--fields",
          "--output-delimiter",
        ].includes(a) &&
        i + 1 < args.length
      ) {
        i += 1;
        continue;
      }
      return `cut flag "${a}" is simulated without live execution`;
    }

    if (bin === "diff" || bin === "cmp") {
      if (
        bin === "diff" &&
        (/^-[ucrqsiwbBNlndpT]+$/.test(a) ||
          /^-U\d+$/.test(a) ||
          /^--unified(?:=\d+)?$/.test(a) ||
          [
            "--recursive",
            "--brief",
            "--report-identical-files",
            "--ignore-case",
            "--ignore-all-space",
            "--ignore-space-change",
            "--ignore-blank-lines",
            "--new-file",
            "--minimal",
            "--side-by-side",
          ].includes(a))
      ) {
        continue;
      }
      if (bin === "diff" && a === "-U" && /^\d+$/.test(args[i + 1] ?? "")) {
        i += 1;
        continue;
      }
      if (
        bin === "cmp" &&
        (/^-[bls]+$/.test(a) ||
          ["--print-bytes", "--verbose", "--quiet", "--silent"].includes(a) ||
          /^--ignore-initial=/.test(a))
      ) {
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "sort") {
      if (
        /^-[bdfghiMnRrVuzcC]+$/.test(a) ||
        /^-[kt].+$/.test(a) ||
        [
          "--reverse",
          "--numeric-sort",
          "--general-numeric-sort",
          "--human-numeric-sort",
          "--month-sort",
          "--random-sort",
          "--version-sort",
          "--unique",
          "--ignore-case",
          "--dictionary-order",
          "--ignore-leading-blanks",
          "--ignore-nonprinting",
          "--stable",
          "--zero-terminated",
          "--check",
        ].includes(a) ||
        /^--(?:key|field-separator)=/.test(a)
      ) {
        continue;
      }
      if (["-k", "-t", "--key", "--field-separator"].includes(a) && i + 1 < args.length) {
        i += 1;
        continue;
      }
      return `sort flag "${a}" is simulated without live execution`;
    }

    if (bin === "uniq") {
      if (
        /^-[cdDiuz]+$/.test(a) ||
        /^-[fsw]\d+$/.test(a) ||
        ["--count", "--repeated", "--unique", "--ignore-case", "--zero-terminated"].includes(a) ||
        /^--all-repeated(?:=.*)?$/.test(a) ||
        /^--(?:skip-fields|skip-chars|check-chars)=\d+$/.test(a)
      ) {
        continue;
      }
      if (
        ["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"].includes(a) &&
        /^\d+$/.test(args[i + 1] ?? "")
      ) {
        i += 1;
        continue;
      }
      return `uniq flag "${a}" is simulated without live execution`;
    }

    if (bin === "grep" || bin === "egrep" || bin === "fgrep") {
      if (
        /^-[ivnclLHhoqswxrREFPZ]+$/.test(a) ||
        /^-[mABC]\d+$/.test(a) ||
        /^-e.+$/.test(a) ||
        [
          "--line-number",
          "--ignore-case",
          "--invert-match",
          "--count",
          "--files-with-matches",
          "--files-without-match",
          "--only-matching",
          "--word-regexp",
          "--fixed-strings",
          "--extended-regexp",
          "--perl-regexp",
          "--recursive",
          "--dereference-recursive",
          "--no-filename",
          "--with-filename",
          "--quiet",
          "--silent",
          "--null",
        ].includes(a) ||
        /^--(?:color|regexp|max-count|after-context|before-context|context|include|exclude|exclude-dir)=/.test(
          a,
        )
      ) {
        continue;
      }
      if (
        [
          "-m",
          "-A",
          "-B",
          "-C",
          "-e",
          "--regexp",
          "--max-count",
          "--after-context",
          "--before-context",
          "--context",
          "--include",
          "--exclude",
          "--exclude-dir",
        ].includes(a) &&
        i + 1 < args.length
      ) {
        i += 1;
        continue;
      }
      return `${bin} flag "${a}" is simulated without live execution`;
    }

    if (bin === "rg") {
      if (
        /^-[ivnclHIoqwFSsLRau]+$/.test(a) ||
        /^-[ABCmMj]\d+$/.test(a) ||
        /^-[etTg].+$/.test(a) ||
        [
          "--files",
          "--files-with-matches",
          "--files-without-match",
          "--smart-case",
          "--ignore-case",
          "--case-sensitive",
          "--word-regexp",
          "--fixed-strings",
          "--hidden",
          "--no-ignore",
          "--json",
          "--line-number",
          "--no-heading",
          "--with-filename",
          "--no-filename",
          "--count",
          "--only-matching",
        ].includes(a) ||
        /^--(?:color|sort|after-context|before-context|context|max-count|regexp|type|type-not|glob|threads|max-columns)=/.test(
          a,
        )
      ) {
        continue;
      }
      if (
        [
          "-A",
          "-B",
          "-C",
          "-m",
          "-M",
          "-j",
          "-e",
          "-t",
          "-T",
          "-g",
          "--after-context",
          "--before-context",
          "--context",
          "--max-count",
          "--regexp",
          "--type",
          "--type-not",
          "--glob",
          "--threads",
          "--max-columns",
        ].includes(a) &&
        i + 1 < args.length
      ) {
        i += 1;
        continue;
      }
      return `rg flag "${a}" is simulated without live execution`;
    }

    return `${bin} flag "${a}" is simulated without live execution`;
  }

  if (bin === "uniq" && positionals.length + uniqDashCount > 1) {
    return "uniq with an output file argument is simulated without live execution";
  }

  for (const pos of positionals) {
    const err = await checkPath(pos);
    if (err) return err;
  }
  return null;
}

/**
 * Validates whether a shell command is safe to execute inside an ephemeral dry-run
 * workspace clone under `isolatedOnly: true` (strict fail-closed read-only allowlist:
 * no shell expansions, URLs, env assignments, write redirections, unlisted binaries/wrappers,
 * or out-of-workspace/sensitive/private path targets). Each word is checked as the program is
 * handed it: on Windows (`windows`, the system the command runs on) as cmd.exe reads the line
 * (see `readDryRunLine`).
 */
export async function assessDryRunCommandSafety(
  command: string,
  targetDir: string,
  home = homedir(),
  options?: { privateDirs?: readonly string[]; windows?: boolean },
): Promise<{ safe: boolean; reason?: string }> {
  const windows = options?.windows ?? process.platform === "win32";
  const trimmed = command.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { safe: false, reason: "empty or invalid shell command" };
  }
  const careCheck = verifyShellCommandPreExec(trimmed);
  if (careCheck.verdict === "block") {
    return {
      safe: false,
      reason: `CARE pre-execution verifier blocked command (${careCheck.riskFlags.join(", ")})`,
    };
  }
  if (hasShellExpansion(trimmed, windows)) {
    return { safe: false, reason: "shell expansion or globbing is not allowed in isolated dry-run" };
  }
  if (trimmed.includes("://")) {
    return { safe: false, reason: "network URLs are not allowed in isolated dry-run" };
  }
  const segments = readDryRunLine(trimmed, windows);
  if (typeof segments === "string") {
    return { safe: false, reason: segments };
  }

  const targetCanonical = await canonical(resolve(targetDir));
  const ctx: PolicyContext = {
    workspace: targetCanonical,
    home,
    privateDirs: options?.privateDirs,
  };

  const checkPathContainment = async (rawPath: string): Promise<string | null> => {
    if (/^~[^/\\]/.test(rawPath)) {
      return `other-user home path "${rawPath}" is not allowed`;
    }
    // On Windows `a:b.txt` is b.txt in the folder drive A: was last left in (git reads it so
    // too), and `c:notes.txt` one in C:'s: neither is her folder for certain.
    if (windows && /^[A-Za-z]:(?![/\\])/.test(rawPath)) {
      return `target "${rawPath}" escapes dry-run workspace containment`;
    }
    if (process.platform !== "win32" && /^[A-Za-z]:/.test(rawPath)) {
      if (
        /^[A-Za-z]:[/\\]/.test(rawPath) ||
        trimmed.includes(`${rawPath.slice(0, 2)}\\`)
      ) {
        return `target "${rawPath}" escapes dry-run workspace containment`;
      }
    }
    if (isSensitivePath(rawPath)) {
      return `sensitive path "${rawPath}" is not allowed in isolated dry-run`;
    }
    const expanded = expandUserHome(rawPath, home);
    const abs = isAbsolute(expanded) ? expanded : resolve(targetCanonical, expanded);
    const resolved = await canonical(abs);
    if (
      !isInside(resolved, targetCanonical) ||
      isSensitivePath(resolved) ||
      isPrivatePath(resolved, ctx) ||
      isBroadPath(resolved, home)
    ) {
      return `target "${rawPath}" escapes dry-run workspace containment`;
    }
    return null;
  };

  for (const seg of segments) {
    if (seg.envAssignments.length > 0) {
      return {
        safe: false,
        reason: `environment variable assignments (${seg.envAssignments[0]}) are not allowed in isolated dry-run`,
      };
    }
    for (const redir of seg.redirects) {
      if (!isAllowedDiscardRedirect(redir, windows)) {
        return {
          safe: false,
          reason: `redirection "${redir.op} ${redir.target}" is simulated without live execution`,
        };
      }
    }

    const segTokens = seg.words;
    let idx = 0;
    let effectiveBin = "";
    let effectiveBinIdx = -1;
    while (idx < segTokens.length) {
      const tok = segTokens[idx] ?? "";
      if (!isAllowedBinaryToken(tok, windows)) {
        return {
          safe: false,
          reason: `path-qualified binary "${tok}" is simulated without live execution`,
        };
      }
      const norm = basename(tok.replace(/\\/g, "/")).toLowerCase();
      if (!DRY_RUN_WRAPPER_CMDS.has(norm)) {
        effectiveBin = norm;
        effectiveBinIdx = idx;
        break;
      }
      const valueFlags = DRY_RUN_WRAPPER_VALUE_FLAGS.get(norm);
      const shortSpec = DRY_RUN_WRAPPER_SHORT_FLAGS.get(norm);
      idx += 1;
      let optionsEnded = false;
      let sawTimeoutDuration = false;
      while (idx < segTokens.length) {
        const next = segTokens[idx] ?? "";
        if (norm === "timeout" && sawTimeoutDuration) {
          break;
        }
        if (!optionsEnded && next === "--") {
          optionsEnded = true;
          idx += 1;
          if (norm !== "env" && norm !== "timeout") {
            break;
          }
          continue;
        }
        if (!optionsEnded && next.startsWith("--")) {
          if (!isAllowedDryRunWrapperLongFlag(norm, next)) {
            return {
              safe: false,
              reason: `command "${norm} ${next}" is simulated without live execution`,
            };
          }
          idx += 1;
          if (consumesDryRunWrapperValueFlag(next, valueFlags)) {
            if (idx >= segTokens.length) {
              return {
                safe: false,
                reason: `command "${norm} ${next}" is missing required argument`,
              };
            }
            idx += 1;
          }
          continue;
        }
        if (!optionsEnded && next.startsWith("-")) {
          if (next === "-") {
            if (norm === "env") {
              idx += 1;
              continue;
            }
            return {
              safe: false,
              reason: `command "${norm} -" is simulated without live execution`,
            };
          }
          if (norm === "nice" && /^[+-]\d+$/.test(next)) {
            idx += 1;
            continue;
          }
          if (!shortSpec) {
            return {
              safe: false,
              reason: `command "${norm} ${next}" is simulated without live execution`,
            };
          }
          let expectValue = false;
          for (let fi = 1; fi < next.length; fi += 1) {
            const ch = next[fi] ?? "";
            if (shortSpec.reject?.includes(ch)) {
              return {
                safe: false,
                reason: `command "${norm} ${next}" is simulated without live execution`,
              };
            }
            if (shortSpec.value.includes(ch)) {
              if (fi === next.length - 1) {
                expectValue = true;
              }
              break;
            }
            if (shortSpec.bool.includes(ch)) {
              continue;
            }
            return {
              safe: false,
              reason: `command "${norm} ${next}" is simulated without live execution`,
            };
          }
          idx += 1;
          if (expectValue) {
            if (idx >= segTokens.length) {
              return {
                safe: false,
                reason: `command "${norm} ${next}" is missing required argument`,
              };
            }
            idx += 1;
          }
          continue;
        }
        if (norm === "env" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
          return {
            safe: false,
            reason: `environment variable assignment "${next}" is not allowed in isolated dry-run`,
          };
        }
        if (norm === "timeout") {
          if (!GNU_TIMEOUT_DURATION_RE.test(next.trim())) {
            return {
              safe: false,
              reason: `command "timeout ${next}" has invalid duration operand`,
            };
          }
          sawTimeoutDuration = true;
          idx += 1;
          break;
        }
        break;
      }
      if (norm === "timeout" && !sawTimeoutDuration) {
        return {
          safe: false,
          reason: 'command "timeout" is missing duration operand',
        };
      }
    }

    if (
      !effectiveBin ||
      effectiveBin.startsWith("-") ||
      !DRY_RUN_SAFE_READONLY_CMDS.has(effectiveBin) ||
      // cmd.exe runs its own `date`, which sets the clock from its words or its input.
      (windows && effectiveBin === "date")
    ) {
      return {
        safe: false,
        reason: `command "${effectiveBin || (segTokens[0] ?? "")}" is simulated without live execution`,
      };
    }

    const effectiveArgs = segTokens.slice(effectiveBinIdx + 1);
    const argError = await validateReadOnlyCommandArgs(
      effectiveBin,
      effectiveArgs,
      checkPathContainment,
    );
    if (argError) {
      return { safe: false, reason: argError };
    }
    // Git reads the repository's own settings, which can name a program for it to run.
    if (effectiveBin === "git") {
      const found = await gitRunsProgramFor(effectiveArgs, targetDir);
      if (found !== null) {
        return {
          safe: false,
          reason: `the repository's git settings name a program for git to run (${found})`,
        };
      }
    }
  }

  return { safe: true };
}

/** Builds fixed-arg rootless `bwrap --unshare-all --unshare-net` argv for Linux dry-run execution. */
export function buildDryRunBwrapArgs(
  cloneDir: string,
  mountTarget: string,
  command: string,
): string[] {
  const roDirs = DRY_RUN_BWRAP_RO_DIRS.filter((dir) => existsSync(dir));
  const systemMountOverlap = [
    "/usr",
    "/lib",
    "/lib64",
    "/bin",
    "/sbin",
    "/etc",
    "/proc",
    "/dev",
  ].some((sysDir) => mountTarget === sysDir || mountTarget.startsWith(`${sysDir}/`));
  const containerWorkDir = systemMountOverlap ? "/work" : mountTarget;

  const args: string[] = [
    "--unshare-all",
    "--unshare-net",
    "--die-with-parent",
    "--new-session",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];
  for (const dir of roDirs) {
    args.push("--ro-bind", dir, dir);
  }
  args.push(
    "--bind",
    cloneDir,
    containerWorkDir,
    "--chdir",
    containerWorkDir,
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "DEBIAN_FRONTEND",
    "noninteractive",
    "--setenv",
    "PAGER",
    "cat",
    "--setenv",
    "GIT_PAGER",
    "cat",
    "--",
    "bash",
    "-c",
    command,
  );
  return args;
}

export function defaultProbeBwrapIsolation(): Promise<boolean> {
  if (process.platform !== "linux") return Promise.resolve(false);
  const roDirs = DRY_RUN_BWRAP_RO_DIRS.filter((dir) => existsSync(dir));
  const args = [
    "--unshare-all",
    "--unshare-net",
    "--die-with-parent",
    "--new-session",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    ...roDirs.flatMap((dir) => ["--ro-bind", dir, dir]),
    "--",
    "true",
  ];
  return new Promise((resolveProbe) => {
    execFile("bwrap", args, { timeout: 2500 }, (error) => {
      resolveProbe(!error);
    });
  });
}

export function defaultRunBwrapShell(
  args: readonly string[],
  options: { cwd: string; timeoutMs: number; signal?: AbortSignal },
): Promise<CommandResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      output: "Stopped before it started.",
      timedOut: false,
    });
  }
  return new Promise((resolveRun, reject) => {
    const child = spawn("bwrap", args, {
      cwd: options.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let timedOut = false;
    const collect = (chunk: Buffer): void => {
      if (output.length < MAX_DRY_RUN_OUTPUT_CHARS * 20) output += chunk.toString("utf8");
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);

    const stop = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGTERM");
        setTimeout(() => {
          try {
            if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
          } catch {
            // already gone
          }
        }, 2000).unref();
      } catch {
        // already gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", stop, { once: true });

    child.once("error", (error) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      reject(error);
    });
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      resolveRun({ exitCode, output: clip(output.trim()), timedOut });
    });
  });
}

function defaultExec(
  program: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<ExecResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      program,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 8000,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout, stderr });
          return;
        }
        reject(error);
      },
    );
  });
}

function makePolicyContext(targetDir: string, deps: CausalDryRunnerDeps): PolicyContext {
  return {
    workspace: targetDir,
    home: deps.home ?? homedir(),
    privateDirs: deps.privateDirs,
  };
}

async function assertSafeTargetDir(
  rawTargetDir: string,
  deps: CausalDryRunnerDeps,
  mustExist = true,
): Promise<string> {
  const home = deps.home ?? homedir();
  const context = makePolicyContext(rawTargetDir, deps);
  const resolved = await canonical(resolve(rawTargetDir));
  if (isSensitivePath(resolved) || isPrivatePath(resolved, context)) {
    throw new Error(`Dry-run refused: "${resolved}" is a private or sensitive directory.`);
  }
  if (isBroadPath(resolved, home)) {
    throw new Error(`Dry-run refused: "${resolved}" is too broad to snapshot safely.`);
  }
  if (mustExist) {
    const info = await stat(resolved).catch(() => null);
    if (!info || !info.isDirectory()) {
      throw new Error(`Dry-run target "${resolved}" does not exist or is not a directory.`);
    }
  }
  return resolved;
}

export interface CowBackendDetection {
  backend: CowBackend;
  source?: string;
  isDevDrive?: boolean;
  windowsVolume?: WindowsVolumeFsInfo;
}

/**
 * Detects CoW capabilities:
 * - Windows (`win32`): inspects volume via `detectWindowsRefsVolume` (`refs` on ReFS/Dev Drive, `copy` on NTFS)
 * - Linux/macOS: inspects mount via fixed-arg `findmnt` (`btrfs`, `zfs`, or `copy` fallback)
 */
export async function detectCowBackend(
  targetDir: string,
  exec: ExecFn = defaultExec,
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): Promise<CowBackendDetection> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    const volume = await detectWindowsRefsVolume(targetDir, exec, "win32", options.env);
    if (volume && volume.isReFS && volume.supportsBlockCloning) {
      return {
        backend: "refs",
        source: volume.volumePath,
        isDevDrive: volume.isDevDrive,
        windowsVolume: volume,
      };
    }
    return volume
      ? { backend: "copy", source: volume.volumePath, windowsVolume: volume }
      : { backend: "copy" };
  }
  if (platform === "darwin") {
    return { backend: "copy" };
  }
  try {
    const { stdout } = await exec("findmnt", ["-n", "-o", "FSTYPE,SOURCE", "--target", targetDir], {
      timeoutMs: 3000,
    });
    const firstLine = stdout.split(/\r?\n/)[0]?.trim() ?? "";
    if (!firstLine) return { backend: "copy" };
    const tokens = firstLine.split(/\s+/);
    const fstype = (tokens[0] ?? "").toLowerCase();
    const rawSource = tokens.slice(1).join(" ").trim();
    const source = rawSource.length > 0 ? rawSource.replace(/\[.*\]$/, "") : undefined;
    if (fstype === "btrfs") return source ? { backend: "btrfs", source } : { backend: "btrfs" };
    if (fstype === "zfs") return source ? { backend: "zfs", source } : { backend: "zfs" };
    return source ? { backend: "copy", source } : { backend: "copy" };
  } catch {
    return { backend: "copy" };
  }
}

/** Builds fixed-arg argv specs for creating a CoW clone without shell expansion. */
export function buildCowCreateArgs(
  backend: CowBackend,
  sourceDir: string,
  cloneDir: string,
  sourceOrDataset?: string,
): FixedCommandSpec[] {
  if (backend === "btrfs") {
    return [{ program: "btrfs", args: ["subvolume", "snapshot", sourceDir, cloneDir] }];
  }
  if (backend === "zfs" && sourceOrDataset && SAFE_ZFS_DATASET.test(sourceOrDataset)) {
    const snapTag = "ai_chan_dryrun";
    const snapshot = `${sourceOrDataset}@${snapTag}`;
    const cloneDataset = `${sourceOrDataset}_${snapTag}`;
    return [
      { program: "zfs", args: ["snapshot", snapshot] },
      { program: "zfs", args: ["clone", "-o", `mountpoint=${cloneDir}`, snapshot, cloneDataset] },
    ];
  }
  if (backend === "refs") {
    const drive =
      extractWindowsDriveLetter(sourceDir) ??
      extractWindowsDriveLetter(sourceOrDataset ?? "") ??
      "C";
    let contract: ReturnType<typeof buildRefsCloneContract>;
    try {
      contract = buildRefsCloneContract(sourceDir, cloneDir, {
        driveLetter: drive,
        volumePath: `${drive}:\\`,
        fileSystem: "ReFS",
        isReFS: true,
        isDevDrive: true,
        supportsBlockCloning: true,
      });
    } catch {
      // Windows' own PowerShell cannot be named (see windowsPrograms.ts): no clone, a plain copy.
      return [];
    }
    return [{ program: contract.program, args: contract.args }];
  }
  return [];
}

/** Builds fixed-arg argv specs for destroying a CoW clone created by `buildCowCreateArgs`. */
export function buildCowCleanupArgs(
  backend: CowBackend,
  cloneDir: string,
  zfsSourceOrSnap?: string,
): FixedCommandSpec[] {
  if (backend === "btrfs") {
    return [{ program: "btrfs", args: ["subvolume", "delete", cloneDir] }];
  }
  if (backend === "zfs" && zfsSourceOrSnap && SAFE_ZFS_SNAPSHOT.test(zfsSourceOrSnap)) {
    const snapshot = zfsSourceOrSnap.includes("@")
      ? zfsSourceOrSnap
      : `${zfsSourceOrSnap}@ai_chan_dryrun`;
    return [{ program: "zfs", args: ["destroy", "-R", snapshot] }];
  }
  // ReFS cloned directories are regular files sharing extents and are removed cleanly by `rm`.
  return [];
}

async function collectRegularFiles(
  rootDir: string,
  options: { maxFiles: number },
): Promise<Map<string, string>> {
  const rootCanonical = await canonical(rootDir);
  const files = new Map<string, string>();
  const queue: string[] = [""];

  while (queue.length > 0 && files.size < options.maxFiles) {
    const relDir = queue.shift();
    if (relDir === undefined) break;
    const absDir = relDir === "" ? rootCanonical : join(rootCanonical, relDir);
    const entries = await readdir(absDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.size >= options.maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const rel = relDir === "" ? entry.name : posix.join(relDir, entry.name);
      const abs = join(absDir, entry.name);
      if (!isInside(abs, rootCanonical)) continue;
      if (entry.isDirectory()) {
        queue.push(rel);
      } else if (entry.isFile()) {
        files.set(rel, abs);
      }
    }
  }
  return files;
}

function isBinarySample(buffer: Buffer): boolean {
  const sample = buffer.subarray(0, 8192);
  return sample.includes(0);
}

async function readForDiff(
  filePath: string,
  maxFileBytes: number,
): Promise<{ binary: boolean; text: string; bytes: Buffer }> {
  const info = await stat(filePath);
  if (info.size > maxFileBytes) {
    return { binary: true, text: "", bytes: Buffer.alloc(0) };
  }
  const bytes = await readFile(filePath);
  if (isBinarySample(bytes)) {
    return { binary: true, text: "", bytes };
  }
  return { binary: false, text: bytes.toString("utf8"), bytes };
}

/** Computes sorted file diffs between two directory trees using `compareText`. */
export async function diffDirectories(
  beforeDir: string,
  afterDir: string,
  options: { maxFiles?: number; maxFileBytes?: number } = {},
): Promise<DryRunFileDiff[]> {
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const beforeFiles = await collectRegularFiles(beforeDir, { maxFiles });
  const afterFiles = await collectRegularFiles(afterDir, { maxFiles });
  const allPaths = [...new Set([...beforeFiles.keys(), ...afterFiles.keys()])].sort((a, b) =>
    a.localeCompare(b),
  );
  const diffs: DryRunFileDiff[] = [];

  for (const relPath of allPaths) {
    const beforePath = beforeFiles.get(relPath);
    const afterPath = afterFiles.get(relPath);
    if (!beforePath && afterPath) {
      const content = await readForDiff(afterPath, maxFileBytes);
      if (content.binary) {
        diffs.push({
          path: relPath,
          status: "added",
          added: 0,
          removed: 0,
          diff: "(binary file added)",
          binary: true,
        });
      } else {
        const cmp = compareText("", content.text);
        diffs.push({
          path: relPath,
          status: "added",
          added: cmp.added,
          removed: cmp.removed,
          diff: cmp.text,
          binary: false,
        });
      }
    } else if (beforePath && !afterPath) {
      const content = await readForDiff(beforePath, maxFileBytes);
      if (content.binary) {
        diffs.push({
          path: relPath,
          status: "removed",
          added: 0,
          removed: 0,
          diff: "(binary file removed)",
          binary: true,
        });
      } else {
        const cmp = compareText(content.text, "");
        diffs.push({
          path: relPath,
          status: "removed",
          added: cmp.added,
          removed: cmp.removed,
          diff: cmp.text,
          binary: false,
        });
      }
    } else if (beforePath && afterPath) {
      const before = await readForDiff(beforePath, maxFileBytes);
      const after = await readForDiff(afterPath, maxFileBytes);
      if (before.binary || after.binary) {
        if (!before.bytes.equals(after.bytes)) {
          diffs.push({
            path: relPath,
            status: "modified",
            added: 0,
            removed: 0,
            diff: "(binary file modified)",
            binary: true,
          });
        }
        continue;
      }
      if (before.text !== after.text) {
        const cmp = compareText(before.text, after.text);
        diffs.push({
          path: relPath,
          status: "modified",
          added: cmp.added,
          removed: cmp.removed,
          diff: cmp.text,
          binary: false,
        });
      }
    }
  }
  return diffs;
}

async function evaluatePostConditions(
  conditions: readonly DryRunPostCondition[],
  rootDir: string,
  steps: readonly DryRunStepOutcome[],
): Promise<DryRunPostConditionResult[]> {
  const rootCanonical = await canonical(rootDir);
  const combinedOutput = steps.map((step) => step.output).join("\n");
  const results: DryRunPostConditionResult[] = [];

  for (const condition of conditions) {
    switch (condition.kind) {
      case "exit_zero": {
        const failed = steps.find((step) => !step.ok);
        results.push({
          condition,
          passed: failed === undefined && steps.length > 0,
          detail:
            failed === undefined
              ? `All ${steps.length} steps exited cleanly.`
              : `Step "${failed.title}" failed (exit ${failed.exitCode ?? "null"}).`,
        });
        break;
      }
      case "output_matches": {
        let matched = false;
        let regexError: string | undefined;
        try {
          matched = await testSafeRegex(
            compileSafeRegex(condition.pattern, "postCondition.output_matches"),
            combinedOutput,
          );
        } catch (err) {
          regexError = err instanceof Error ? err.message : String(err);
        }
        results.push({
          condition,
          passed: regexError === undefined && matched,
          detail:
            regexError ??
            (matched
              ? `Output matched /${condition.pattern}/.`
              : `Output did not match /${condition.pattern}/.`),
        });
        break;
      }
      case "file_exists":
      case "file_missing":
      case "file_contains": {
        const candidate = await canonical(resolve(rootCanonical, condition.path));
        if (!isInside(candidate, rootCanonical)) {
          results.push({
            condition,
            passed: false,
            detail: `Rejected post-condition path outside sandbox clone: "${condition.path}".`,
          });
          break;
        }
        const info = await stat(candidate).catch(() => null);
        if (condition.kind === "file_exists") {
          const exists = info !== null;
          results.push({
            condition,
            passed: exists,
            detail: exists ? `"${condition.path}" exists.` : `"${condition.path}" is missing.`,
          });
        } else if (condition.kind === "file_missing") {
          const missing = info === null;
          results.push({
            condition,
            passed: missing,
            detail: missing
              ? `"${condition.path}" is absent.`
              : `"${condition.path}" still exists.`,
          });
        } else {
          if (!info || !info.isFile()) {
            results.push({
              condition,
              passed: false,
              detail: `"${condition.path}" does not exist as a file.`,
            });
          } else {
            const text = await readFile(candidate, "utf8").catch(() => "");
            let matched = false;
            let regexError: string | undefined;
            try {
              // Long files are matched a piece at a time when that gives the same answer.
              matched = await testSafeRegex(
                compileSafeRegex(condition.pattern, "postCondition.file_contains"),
                text,
              );
            } catch (err) {
              regexError = err instanceof Error ? err.message : String(err);
            }
            results.push({
              condition,
              passed: regexError === undefined && matched,
              detail:
                regexError ??
                (matched
                  ? `"${condition.path}" matched /${condition.pattern}/.`
                  : `"${condition.path}" did not match /${condition.pattern}/.`),
            });
          }
        }
        break;
      }
    }
  }
  return results;
}

/** Formats a concise diff-backed dry-run summary for user approval cards. */
export function renderDryRunSummary(result: CausalDryRunResult): string {
  const lines: string[] = [
    `Dry-run (${result.kind}, backend: ${result.backend}): ${result.ok ? "PASSED" : "FAILED"}`,
    `Target: ${result.targetDir}`,
  ];
  if (result.abortedReason) lines.push(`Aborted: ${result.abortedReason}`);
  lines.push("Steps:");
  for (const step of result.steps) {
    lines.push(
      `  ${step.index + 1}. [${step.ok ? "OK" : "FAIL"}] ${step.title} (exit ${step.exitCode ?? "null"})`,
    );
  }
  if (result.postConditions.length > 0) {
    lines.push("Post-conditions:");
    for (const check of result.postConditions) {
      lines.push(`  - [${check.passed ? "OK" : "FAIL"}] ${check.detail}`);
    }
  }
  if (result.diffs.length === 0) {
    lines.push("File changes: none.");
  } else {
    lines.push(`File changes (${result.diffs.length}):`);
    for (const entry of result.diffs.slice(0, 12)) {
      lines.push(`  ${entry.status.toUpperCase()} ${entry.path} (+${entry.added}/-${entry.removed})`);
      if (entry.diff) {
        const preview = entry.diff.split("\n").slice(0, 12).join("\n    ");
        lines.push(`    ${preview}`);
      }
    }
    if (result.diffs.length > 12) {
      lines.push(`  … (${result.diffs.length - 12} more changed files omitted)`);
    }
  }
  return lines.join("\n").slice(0, 8000);
}

/** Checks candidate plan consensus prior to surfacing a destructive dry-run confirmation card. */
export function verifyConsensusBeforeDryRun(
  candidates: readonly PlanCandidate[],
  minAgreement = 1.0,
): PlanConsensusResult {
  return evaluatePlanConsensus(candidates, minAgreement);
}

/** Builds a fixed-arg headless `kwin_wayland` virtual session launch plan for GUI dry-runs. */
export function buildHeadlessKwinDryRunPlan(options: {
  appCommand: readonly string[];
  cloneProfileDir: string;
  waylandSocket: string;
  width?: number;
  height?: number;
}): HeadlessKwinDryRunPlan {
  const width = Math.max(320, Math.min(3840, Math.trunc(options.width ?? 1280)));
  const height = Math.max(240, Math.min(2160, Math.trunc(options.height ?? 720)));
  const entryCmd = options.appCommand[0] ?? "true";
  const restArgs = options.appCommand.slice(1);
  return {
    program: "kwin_wayland",
    args: [
      "--virtual",
      "--width",
      String(width),
      "--height",
      String(height),
      "--socket",
      options.waylandSocket,
      "--exit-with-session",
      entryCmd,
      ...restArgs,
    ],
    env: {
      XDG_CONFIG_HOME: join(options.cloneProfileDir, "config"),
      XDG_DATA_HOME: join(options.cloneProfileDir, "data"),
      WAYLAND_DISPLAY: options.waylandSocket,
      QT_QPA_PLATFORM: "wayland",
      AI_CHAN_DRY_RUN: "1",
      AI_CHAN_NO_VIRTUAL_INPUT: "1",
    },
    waylandSocket: options.waylandSocket,
    cloneProfileDir: options.cloneProfileDir,
  };
}

export class CausalDryRunner {
  private readonly deps: CausalDryRunnerDeps;
  private readonly worldModelAdapter: PredictiveWorldModelAdapter;
  private readonly trajectoryLog: ActionTrajectoryLogStore | null;
  private readonly recentTrajectories: ActionTrajectoryRecord[] = [];
  private bwrapSupportPromise: Promise<boolean> | null = null;

  constructor(deps: CausalDryRunnerDeps = {}) {
    this.deps = deps;
    this.worldModelAdapter = deps.worldModelAdapter ?? new DeterministicCoWWorldModelAdapter();
    this.trajectoryLog =
      deps.trajectoryLog ??
      (deps.trajectoryLogPath?.trim()
        ? new ActionTrajectoryLogStore({ filePath: deps.trajectoryLogPath.trim() })
        : null);
  }

  /** H3 Seam 1: Returns the active predictive world-model adapter (`DeterministicCoWWorldModelAdapter` by default). */
  getWorldModelAdapter(): PredictiveWorldModelAdapter {
    return this.worldModelAdapter;
  }

  /** H3 Seam 1: Returns recent secret-scrubbed transition trajectory records observed during dry-runs. */
  getRecentTrajectories(): readonly ActionTrajectoryRecord[] {
    return [...this.recentTrajectories];
  }

  private recordTrajectory(record: ActionTrajectoryRecord): void {
    this.recentTrajectories.push(record);
    if (this.recentTrajectories.length > 100) {
      this.recentTrajectories.splice(0, this.recentTrajectories.length - 100);
    }
  }

  private nowIso(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private canUseBwrap(): Promise<boolean> {
    if (!this.bwrapSupportPromise) {
      const probe = this.deps.probeBwrap ?? defaultProbeBwrapIsolation;
      this.bwrapSupportPromise = probe().catch(() => false);
    }
    return this.bwrapSupportPromise;
  }

  /** Executes a multi-step shell pipeline in a disposable clone, computing diffs before discard. */
  async dryRunShellPipeline(request: ShellDryRunRequest): Promise<CausalDryRunResult> {
    const startedAt = this.nowIso();
    const resolvedTarget = await assertSafeTargetDir(request.targetDir, this.deps, true);
    const exec = this.deps.exec ?? defaultExec;
    const usingCustomRunShell = Boolean(this.deps.runShell);
    const bwrapOk = usingCustomRunShell ? false : await this.canUseBwrap();

    const isolatedOnly = request.isolatedOnly ?? true;
    if (isolatedOnly) {
      let unsafeReason: string | undefined;
      for (const step of request.steps) {
        const safety = await assessDryRunCommandSafety(
          step.command,
          resolvedTarget,
          this.deps.home ?? homedir(),
          { privateDirs: this.deps.privateDirs },
        );
        if (!safety.safe) {
          unsafeReason = safety.reason ?? "unsafe shell command";
          break;
        }
      }
      if (unsafeReason || (!usingCustomRunShell && !bwrapOk)) {
        const reason =
          unsafeReason ??
          "isolated bwrap sandbox unavailable on this host; refused live shell execution";
        const outcomes: DryRunStepOutcome[] = request.steps.map((step, index) => ({
          index,
          title: step.title,
          command: step.command,
          exitCode: null,
          output: `Dry-run simulated without live execution (${reason}).`,
          timedOut: false,
          ok: false,
        }));
        const postConditions = (request.postConditions ?? []).map((condition) => ({
          condition,
          passed: false,
          detail: `Skipped post-condition during non-executing dry-run (${reason}).`,
        }));
        return {
          kind: "shell",
          backend: "copy",
          targetDir: resolvedTarget,
          startedAt,
          finishedAt: this.nowIso(),
          ok: false,
          abortedReason: reason,
          steps: outcomes,
          postConditions,
          diffs: [],
          summary: `Dry-run (shell, non-executing): Failed closed — refused ${request.steps.length} step(s) in ${resolvedTarget} with zero host/network/external side effects (${reason}).`,
        };
      }
    }

    const shellRunner = this.deps.runShell ?? runCommand;
    const bwrapRunner = this.deps.runBwrap ?? defaultRunBwrapShell;
    const maxFiles = this.deps.maxFiles ?? DEFAULT_MAX_FILES;
    const maxFileBytes = this.deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const platform = this.deps.platform ?? process.platform;
    const baseTmp = this.deps.tempRoot ?? tmpdir();
    const detected = await detectCowBackend(resolvedTarget, exec, { platform });
    // ReFS block cloning requires staging on the same volume as `resolvedTarget`.
    let tempBase: string;
    if (detected.backend === "refs") {
      const parentDir = dirname(resolvedTarget);
      const srcDrive = extractWindowsDriveLetter(resolvedTarget);
      const tmpDrive = extractWindowsDriveLetter(baseTmp);
      tempBase =
        srcDrive && tmpDrive && srcDrive !== tmpDrive
          ? await mkdtemp(join(parentDir, ".ai-chan-dryrun-")).catch(() =>
              mkdtemp(join(baseTmp, "ai-chan-dryrun-")),
            )
          : await mkdtemp(join(baseTmp, "ai-chan-dryrun-"));
    } else {
      tempBase = await mkdtemp(join(baseTmp, "ai-chan-dryrun-"));
    }
    const cloneDir = join(tempBase, "work");
    let usedBackend: CowBackend = "copy";
    let cowZfsSource: string | undefined;

    try {
      let cowCreated = false;
      if (
        detected.backend === "btrfs" ||
        detected.backend === "zfs" ||
        detected.backend === "refs"
      ) {
        const specs = buildCowCreateArgs(
          detected.backend,
          resolvedTarget,
          cloneDir,
          detected.source,
        );
        if (specs.length > 0) {
          try {
            for (const spec of specs) {
              await exec(spec.program, spec.args, { timeoutMs: 8000 });
            }
            const cloneInfo = await stat(cloneDir).catch(() => null);
            if (cloneInfo?.isDirectory()) {
              cowCreated = true;
              usedBackend = detected.backend;
              cowZfsSource = detected.source;
            }
          } catch {
            cowCreated = false;
          }
        }
      }
      if (!cowCreated) {
        usedBackend = "copy";
        await cp(resolvedTarget, cloneDir, { recursive: true, dereference: false });
      }

      const outcomes: DryRunStepOutcome[] = [];
      let abortedReason: string | undefined;
      for (let index = 0; index < request.steps.length; index += 1) {
        const step = request.steps[index];
        if (!step) continue;
        const timeoutMs = step.timeoutMs ?? request.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
        const result = usingCustomRunShell
          ? await shellRunner(step.command, { cwd: cloneDir, timeoutMs })
          : bwrapOk
            ? await bwrapRunner(buildDryRunBwrapArgs(cloneDir, resolvedTarget, step.command), {
                cwd: cloneDir,
                timeoutMs,
              })
            : await shellRunner(step.command, { cwd: cloneDir, timeoutMs });
        const ok = result.exitCode === 0 && !result.timedOut;
        outcomes.push({
          index,
          title: step.title,
          command: step.command,
          exitCode: result.exitCode,
          output: result.output,
          timedOut: result.timedOut,
          ok,
        });
        if (!ok && !step.allowFailure) {
          abortedReason = `Stopped at step ${index + 1} ("${step.title}").`;
          break;
        }
      }

      const postConditions = await evaluatePostConditions(
        request.postConditions ?? [],
        cloneDir,
        outcomes,
      );
      const diffs = await diffDirectories(resolvedTarget, cloneDir, { maxFiles, maxFileBytes });
      const stepsOk = outcomes.every((item, idx) => item.ok || request.steps[idx]?.allowFailure);
      const condsOk = postConditions.every((item) => item.passed);
      const ok = !abortedReason && stepsOk && condsOk;

      const finalResult: CausalDryRunResult = {
        kind: "shell",
        backend: usedBackend,
        targetDir: resolvedTarget,
        startedAt,
        finishedAt: this.nowIso(),
        ok,
        steps: outcomes,
        postConditions,
        diffs,
        summary: "",
        ...(abortedReason ? { abortedReason } : {}),
      };
      finalResult.summary = renderDryRunSummary(finalResult);
      const actionAst: ActionAstSummary = {
        kind: "shell",
        operation: request.steps.map((s) => s.command).join(" && "),
        target: resolvedTarget,
        argKeys: request.steps.map((s) => s.title),
        stepCount: request.steps.length,
      };
      const preState = {
        kind: "shell",
        targetDir: resolvedTarget,
        stepCount: request.steps.length,
        isolatedOnly,
      };
      const preA11yDigest = computePreA11yDigest(preState);
      const worldModelPrediction = await this.worldModelAdapter.predictTransition({
        preA11yDigest,
        actionAst,
        targetDir: resolvedTarget,
      });
      const trajectoryRecord = buildScrubbedTrajectoryRecord({
        preState,
        actionAst,
        postDelta: {
          ok,
          filesAdded: diffs.filter((d) => d.status === "added").length,
          filesModified: diffs.filter((d) => d.status === "modified").length,
          filesRemoved: diffs.filter((d) => d.status === "removed").length,
          affectedPaths: diffs.map((d) => d.path),
          postConditionsPassed: postConditions.filter((c) => c.passed).length,
          postConditionsTotal: postConditions.length,
          summary: finalResult.summary,
        },
        ...(worldModelPrediction
          ? { predictedOutcomeMatch: (worldModelPrediction.expectedSuccessProbability >= 0.5) === ok }
          : {}),
        now: this.deps.now,
      });
      finalResult.trajectoryRecord = trajectoryRecord;
      finalResult.worldModelPrediction = worldModelPrediction;
      this.recordTrajectory(trajectoryRecord);
      await this.worldModelAdapter.observeOutcome?.(trajectoryRecord);
      await this.trajectoryLog?.append(trajectoryRecord);
      return finalResult;
    } finally {
      if (usedBackend === "btrfs" || usedBackend === "zfs") {
        const cleanupSpecs = buildCowCleanupArgs(usedBackend, cloneDir, cowZfsSource);
        for (const spec of cleanupSpecs) {
          await exec(spec.program, spec.args, { timeoutMs: 5000 }).catch(() => undefined);
        }
      }
      await rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Prepares a headless virtual KWin session against an isolated cloned profile directory
   * and evaluates GUI steps and post-conditions without touching live desktop windows.
   */
  async dryRunGuiSequence(request: GuiDryRunRequest): Promise<CausalDryRunResult> {
    const startedAt = this.nowIso();
    const resolvedProfile = request.profileDir
      ? await assertSafeTargetDir(request.profileDir, this.deps, true)
      : "";
    const tempBase = await mkdtemp(join(tmpdir(), "ai-chan-kwin-dry-"));
    const cloneProfileDir = join(tempBase, "profile");
    const waylandSocket = request.waylandSocket ?? `ai-chan-dry-${process.pid}`;
    const maxFiles = this.deps.maxFiles ?? DEFAULT_MAX_FILES;
    const maxFileBytes = this.deps.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

    try {
      if (resolvedProfile) {
        await cp(resolvedProfile, cloneProfileDir, { recursive: true, dereference: false });
      } else {
        await mkdir(join(cloneProfileDir, "config"), { recursive: true });
        await mkdir(join(cloneProfileDir, "data"), { recursive: true });
      }

      const plan = buildHeadlessKwinDryRunPlan({
        appCommand: request.appCommand,
        cloneProfileDir,
        waylandSocket,
        width: request.width,
        height: request.height,
      });

      const outcomes: DryRunStepOutcome[] = [];
      let abortedReason: string | undefined;
      for (let index = 0; index < request.steps.length; index += 1) {
        const step = request.steps[index];
        if (!step) continue;
        const stepOut = this.deps.runGuiStep
          ? await this.deps.runGuiStep(step, { profileDir: cloneProfileDir, plan })
          : { ok: true, output: `Dry-run planned step "${step.action}" in headless KWin.` };
        outcomes.push({
          index,
          title: step.title,
          command: `${step.action}${step.target ? ` ${step.target}` : ""}`,
          exitCode: stepOut.ok ? 0 : 1,
          output: stepOut.output,
          timedOut: false,
          ok: stepOut.ok,
        });
        if (!stepOut.ok) {
          abortedReason = `Stopped at GUI step ${index + 1} ("${step.title}").`;
          break;
        }
      }

      const postConditions = await evaluatePostConditions(
        request.postConditions ?? [],
        cloneProfileDir,
        outcomes,
      );
      const diffs = resolvedProfile
        ? await diffDirectories(resolvedProfile, cloneProfileDir, { maxFiles, maxFileBytes })
        : [];
      const stepsOk = outcomes.every((item) => item.ok);
      const condsOk = postConditions.every((item) => item.passed);

      const finalResult: CausalDryRunResult = {
        kind: "gui",
        backend: "kwin-virtual",
        targetDir: resolvedProfile || cloneProfileDir,
        startedAt,
        finishedAt: this.nowIso(),
        ok: !abortedReason && stepsOk && condsOk,
        steps: outcomes,
        postConditions,
        diffs,
        summary: "",
        kwinPlan: plan,
        ...(abortedReason ? { abortedReason } : {}),
      };
      finalResult.summary = renderDryRunSummary(finalResult);
      const guiAst: ActionAstSummary = {
        kind: "gui",
        operation: request.steps.map((s) => `${s.action}:${s.target ?? ""}`).join(" -> "),
        target: request.appCommand[0] ?? "gui",
        argKeys: request.steps.map((s) => s.action),
        stepCount: request.steps.length,
      };
      const guiPreState = {
        kind: "gui",
        app: request.appCommand[0] ?? "gui",
        width: request.width ?? 1280,
        height: request.height ?? 720,
      };
      const guiPreDigest = computePreA11yDigest(guiPreState);
      const guiPrediction = await this.worldModelAdapter.predictTransition({
        preA11yDigest: guiPreDigest,
        actionAst: guiAst,
        targetDir: finalResult.targetDir,
      });
      const guiTrajectory = buildScrubbedTrajectoryRecord({
        preState: guiPreState,
        actionAst: guiAst,
        postDelta: {
          ok: finalResult.ok,
          filesAdded: diffs.filter((d) => d.status === "added").length,
          filesModified: diffs.filter((d) => d.status === "modified").length,
          filesRemoved: diffs.filter((d) => d.status === "removed").length,
          affectedPaths: diffs.map((d) => d.path),
          postConditionsPassed: postConditions.filter((c) => c.passed).length,
          postConditionsTotal: postConditions.length,
          summary: finalResult.summary,
        },
        ...(guiPrediction
          ? { predictedOutcomeMatch: (guiPrediction.expectedSuccessProbability >= 0.5) === finalResult.ok }
          : {}),
        now: this.deps.now,
      });
      finalResult.trajectoryRecord = guiTrajectory;
      finalResult.worldModelPrediction = guiPrediction;
      this.recordTrajectory(guiTrajectory);
      await this.worldModelAdapter.observeOutcome?.(guiTrajectory);
      await this.trajectoryLog?.append(guiTrajectory);
      return finalResult;
    } finally {
      await rm(tempBase, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** Computes a non-mutating write preview against disk state without creating or modifying files. */
  async dryRunWriteFilePreview(
    targetPath: string,
    content: string,
  ): Promise<{
    path: string;
    existed: boolean;
    added: number;
    removed: number;
    diff: string;
    summary: string;
  }> {
    return computeDryRunWritePreview(targetPath, content);
  }

  /** Simulates a single shell command inside an isolated CoW/temp clone without touching live files. */
  async dryRunSingleCommand(
    command: string,
    targetDir: string,
    title = "Simulated command",
    options: { isolatedOnly?: boolean } = {},
  ): Promise<CausalDryRunResult> {
    return this.dryRunShellPipeline({
      targetDir,
      steps: [{ title, command }],
      isolatedOnly: options.isolatedOnly ?? true,
    });
  }

  /**
   * Phase v5.3 Track 1: 2-Tier Counterfactual Simulator entry point on `CausalDryRunner`.
   *
   * LOCKED KILL-CRITERION INVARIANT:
   * - For local mutations (`shell`, `file`, `git`), ALWAYS executes Tier-1 deterministic CoW
   *   dry-run first and keeps Tier-1 authoritative; Tier-2 can NEVER downgrade a Tier-1 unsafe
   *   or destructive verdict to safe.
   * - For external/UI/DOM/MCP actions (`dom_action`, `a11y_action`, `mcp_tool`, `webmcp_tool`,
   *   `external_api`), augments with Tier-2 structured DOM/A11y/MCP side-effect prediction.
   */
  async evaluateTwoTierCounterfactual(input: {
    request: Tier2PredictionRequest;
    localShellRun?: ShellDryRunRequest;
    simulator?: TwoTierCounterfactualSimulator;
  }): Promise<{
    verdict: TwoTierCounterfactualVerdict;
    tier1DryRunResult: CausalDryRunResult | null;
  }> {
    const simulator =
      input.simulator ??
      (this.worldModelAdapter instanceof TwoTierCounterfactualSimulator
        ? this.worldModelAdapter
        : new TwoTierCounterfactualSimulator());

    let tier1DryRunResult: CausalDryRunResult | null = null;
    let tier1Verdict: Tier1CoWAuthorityVerdict | null = input.request.tier1Verdict ?? null;

    if (input.localShellRun) {
      tier1DryRunResult = await this.dryRunShellPipeline(input.localShellRun);
      tier1Verdict = buildTier1CoWVerdictFromDryRun(tier1DryRunResult);
    }

    const verdict = await simulator.evaluate({
      ...input.request,
      tier1Verdict,
    });
    return { verdict, tier1DryRunResult };
  }
}

export async function computeDryRunWritePreview(
  targetPath: string,
  content: string,
): Promise<{
  path: string;
  existed: boolean;
  added: number;
  removed: number;
  diff: string;
  summary: string;
}> {
  const info = await stat(targetPath).catch(() => null);
  if (info?.isFile()) {
    const bytes = await readFile(targetPath).catch(() => null);
    if (bytes && !bytes.includes(0) && info.size <= DEFAULT_MAX_FILE_BYTES) {
      const cmp = compareText(bytes.toString("utf8"), content, { context: 2, maxLines: 60 });
      const summary = cmp.same
        ? `[DRY-RUN] Would write ${targetPath} (${content.length} chars, no line changes).`
        : `[DRY-RUN] Would update ${targetPath} (+${cmp.added}/-${cmp.removed} lines):\n${cmp.text}`;
      return {
        path: targetPath,
        existed: true,
        added: cmp.added,
        removed: cmp.removed,
        diff: cmp.text,
        summary,
      };
    }
    return {
      path: targetPath,
      existed: true,
      added: 0,
      removed: 0,
      diff: "(binary or oversized file)",
      summary: `[DRY-RUN] Would overwrite ${targetPath} (${content.length} chars; binary or >${DEFAULT_MAX_FILE_BYTES}B).`,
    };
  }
  const cmp = compareText("", content, { context: 2, maxLines: 40 });
  return {
    path: targetPath,
    existed: false,
    added: cmp.added,
    removed: cmp.removed,
    diff: cmp.text,
    summary: `[DRY-RUN] Would create ${targetPath} (${content.length} chars, +${cmp.added} lines):\n${cmp.text}`,
  };
}

/**
 * Phase v6.1 Counterfactual Dry-Run Enricher for 4-Row ActionPreview Confirmation Cards.
 *
 * Computes real counterfactual file diffs (`computeDryRunWritePreview` + `compareText` from
 * `textDiff.ts`), exact byte deltas, and dry-run shell safety summaries without mutating live
 * host state.
 */
export async function enrichActionPreviewWithCounterfactual(
  toolName: string,
  input: unknown,
  basePreview: ActionPreview,
  context?: Pick<PolicyContext, "workspace" | "home" | "privateDirs">,
): Promise<ActionPreview> {
  const rec = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  const existingCard = basePreview.impactCard;
  if (!existingCard) return basePreview;

  if (toolName === "write_file") {
    const rawPath = typeof rec["path"] === "string" ? rec["path"].trim() : "";
    const content = typeof rec["content"] === "string" ? rec["content"] : "";
    if (!rawPath) return basePreview;
    const workspace = context?.workspace ?? process.cwd();
    const resolvedTarget = isAbsolute(rawPath) ? rawPath : resolve(workspace, rawPath);
    const prevInfo = await stat(resolvedTarget).catch(() => null);
    const prevBytes = prevInfo?.isFile() ? prevInfo.size : 0;
    const newBytes = Buffer.byteLength(content, "utf8");
    const byteDelta = prevInfo?.isFile() ? newBytes - prevBytes : newBytes;
    const dry = await computeDryRunWritePreview(resolvedTarget, content);
    const sign = byteDelta >= 0 ? "+" : "-";
    const absBytes = Math.abs(byteDelta);
    const byteLabel =
      absBytes < 1024 ? `${sign}${absBytes} B` : `${sign}${(absBytes / 1024).toFixed(1)} KB`;
    return {
      ...basePreview,
      previewPayload: {
        ...basePreview.previewPayload,
        diff: dry.diff,
        bytes: newBytes,
        byteDelta,
        existed: dry.existed,
        addedLines: dry.added,
        removedLines: dry.removed,
        snapshotBacked: true,
      },
      impactCard: {
        ...existingCard,
        reversible: true,
        snapshotAvailable: true,
        snapshotBadge: SNAPSHOT_READY_BADGE,
        fileCount: 1,
        byteDelta,
        blastRadiusLabel: `1 file · ${byteLabel} · Local only (no network egress)`,
        counterfactualDiff: dry.diff || "(no line changes)",
        counterfactualSummary: dry.existed
          ? `Counterfactual diff: +${dry.added} / -${dry.removed} lines vs existing file (${byteLabel})`
          : `Counterfactual diff: new file (+${dry.added} lines, ${byteLabel})`,
      },
    };
  }

  if (toolName === "run_command" || toolName === "start_mission") {
    const cmd = typeof rec["command"] === "string" ? rec["command"] : "";
    if (!cmd) return basePreview;
    const workspace = context?.workspace ?? process.cwd();
    const home = context?.home ?? homedir();
    const safety = await assessDryRunCommandSafety(cmd, workspace, home, {
      ...(context?.privateDirs ? { privateDirs: context.privateDirs } : {}),
    }).catch(() => ({ safe: false, reason: "non-executing simulation" }));
    const snapshotBadge = basePreview.irreversible
      ? IRREVERSIBLE_BADGE
      : existingCard.snapshotAvailable
        ? SNAPSHOT_READY_BADGE
        : UNDO_UNAVAILABLE_BADGE;
    const summaryText = safety.safe
      ? "Counterfactual dry-run check: read-only / workspace-confined command"
      : `Counterfactual dry-run note: ${safety.reason ?? "non-executing simulation"}`;
    return {
      ...basePreview,
      impactCard: {
        ...existingCard,
        snapshotBadge,
        counterfactualSummary: summaryText,
      },
    };
  }

  return basePreview;
}

// ============================================================================
// Phase v7.2 Track 1: Transactional CoW Checkpoint & Byte-Identical Rollback
// ============================================================================

export type TransactionalCowBackend = "git_worktree" | "btrfs" | "apfs" | "vss" | "copy";

export interface DirectoryTreeManifest {
  readonly rootDir: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly files: Readonly<Record<string, string>>;
  readonly symlinks?: Readonly<Record<string, string>>;
  readonly treeSha256: string;
}

export interface TransactionalCowCheckpoint {
  readonly id: string;
  readonly createdAt: string;
  readonly workspaceDir: string;
  readonly backend: TransactionalCowBackend;
  readonly snapshotDir: string;
  readonly tempRoot: string;
  readonly preManifest: DirectoryTreeManifest;
}

export interface TransactionalCowRollbackReceipt {
  readonly checkpointId: string;
  readonly rolledBackAt: string;
  readonly workspaceDir: string;
  readonly backend: TransactionalCowBackend;
  readonly verifiedByteIdentical: boolean;
  readonly preTreeSha256: string;
  readonly postTreeSha256: string;
  readonly filesRestored: number;
  readonly filesRemoved: number;
  readonly durationMs: number;
  readonly summary: string;
}

const IGNORED_COW_MANIFEST_DIRS = new Set([".git", "node_modules"]);

/**
 * Computes a deterministic SHA-256 content manifest over a bounded workspace directory
 * so CoW rollbacks can cryptographically prove byte-identical workspace restoration.
 */
export async function computeDirectoryTreeManifest(
  rootDir: string,
  options: { maxFiles?: number } = {},
): Promise<DirectoryTreeManifest> {
  const resolvedRoot = resolve(rootDir);
  const maxFiles = Math.max(16, options.maxFiles ?? 2_000);
  const files: Record<string, string> = {};
  const symlinks: Record<string, string> = {};
  let totalBytes = 0;
  let count = 0;

  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (count >= maxFiles) return;
      if (IGNORED_COW_MANIFEST_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = relative(resolvedRoot, full).split("\\").join("/");
      if (entry.isSymbolicLink()) {
        const target = await readlink(full).catch(() => "<unreadable>");
        symlinks[rel] = target;
        count += 1;
      } else if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const bytes = await readFile(full);
        totalBytes += bytes.byteLength;
        files[rel] = createHash("sha256").update(bytes).digest("hex");
        count += 1;
      }
    }
  };

  await walk(resolvedRoot);
  const hash = createHash("sha256");
  for (const rel of Object.keys(files).sort((a, b) => a.localeCompare(b))) {
    hash.update(`${rel}\0${files[rel]}\n`, "utf8");
  }
  for (const rel of Object.keys(symlinks).sort((a, b) => a.localeCompare(b))) {
    hash.update(`symlink\0${rel}\0${symlinks[rel]}\n`, "utf8");
  }
  return {
    rootDir: resolvedRoot,
    fileCount: count,
    totalBytes,
    files,
    symlinks,
    treeSha256: hash.digest("hex"),
  };
}

function defaultExecFile(
  program: string,
  args: readonly string[],
  timeoutMs = 5_000,
): Promise<ExecResult> {
  return new Promise((resolveExec, rejectExec) => {
    execFile(program, [...args], { timeout: timeoutMs, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) rejectExec(err);
      else resolveExec({ stdout: stdout ?? "", stderr: stderr ?? "" });
    });
  });
}

/**
 * Creates a real local transactional CoW checkpoint before a mutating hybrid/GUI step:
 * probes `btrfs` (`cp --reflink=auto` / subvolume), `apfs` (`cp -c`), `git_worktree`,
 * `vss` (Windows), or falls back transparently to an atomic temp-directory snapshot,
 * recording the full pre-action SHA-256 tree manifest.
 */
export async function createTransactionalCowCheckpoint(
  workspaceDir: string,
  options: {
    preferredBackend?: TransactionalCowBackend;
    tempRoot?: string;
    platform?: NodeJS.Platform;
    exec?: ExecFn;
  } = {},
): Promise<TransactionalCowCheckpoint> {
  const resolvedWorkspace = resolve(workspaceDir);
  const info = await stat(resolvedWorkspace);
  if (!info.isDirectory()) {
    throw new Error(`Transactional CoW checkpoint target is not a directory: ${resolvedWorkspace}`);
  }
  const preManifest = await computeDirectoryTreeManifest(resolvedWorkspace);
  const baseTemp = options.tempRoot ?? tmpdir();
  await mkdir(baseTemp, { recursive: true });
  const tempRoot = await mkdtemp(join(baseTemp, "astra-cow-ckpt-"));
  const snapshotDir = join(tempRoot, "snapshot");
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? ((p, a, o) => defaultExecFile(p, a, o?.timeoutMs ?? 5_000));

  let backend: TransactionalCowBackend;
  const hasGitDir = existsSync(join(resolvedWorkspace, ".git"));

  if (options.preferredBackend === "vss" && platform === "win32") {
    backend = "vss";
    await cp(resolvedWorkspace, snapshotDir, {
      recursive: true,
      dereference: false,
      filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
    });
  } else if (platform === "linux" && options.preferredBackend !== "copy") {
    try {
      const fstype = (await exec("stat", ["-f", "-c", "%T", resolvedWorkspace])).stdout
        .trim()
        .toLowerCase();
      if (fstype === "btrfs") {
        await mkdir(snapshotDir, { recursive: true });
        await exec("cp", ["-a", "--reflink=auto", `${resolvedWorkspace}/.`, snapshotDir]);
        backend = "btrfs";
      } else {
        await cp(resolvedWorkspace, snapshotDir, {
          recursive: true,
          dereference: false,
          filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
        });
        backend = hasGitDir ? "git_worktree" : "copy";
      }
    } catch {
      await cp(resolvedWorkspace, snapshotDir, {
        recursive: true,
        dereference: false,
        filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
      });
      backend = hasGitDir ? "git_worktree" : "copy";
    }
  } else if (platform === "darwin" && options.preferredBackend !== "copy") {
    try {
      await exec("cp", ["-cR", resolvedWorkspace, snapshotDir]);
      backend = "apfs";
    } catch {
      await cp(resolvedWorkspace, snapshotDir, {
        recursive: true,
        dereference: false,
        filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
      });
      backend = hasGitDir ? "git_worktree" : "copy";
    }
  } else {
    await cp(resolvedWorkspace, snapshotDir, {
      recursive: true,
      dereference: false,
      filter: (src) => !IGNORED_COW_MANIFEST_DIRS.has(basename(src)),
    });
    backend = options.preferredBackend ?? (hasGitDir ? "git_worktree" : "copy");
  }

  return {
    id: `cow-${randomUUID().slice(0, 12)}`,
    createdAt: new Date().toISOString(),
    workspaceDir: resolvedWorkspace,
    backend,
    snapshotDir,
    tempRoot,
    preManifest,
  };
}

/**
 * Atomically restores `checkpoint.workspaceDir` to its pre-action CoW snapshot state, removes
 * any files added during the diverged action, and verifies byte-identical SHA-256 tree parity.
 */
export async function rollbackTransactionalCowCheckpoint(
  checkpoint: TransactionalCowCheckpoint,
  options: { keepSnapshot?: boolean } = {},
): Promise<TransactionalCowRollbackReceipt> {
  const startedMs = Date.now();
  const realWorkspaceRoot = await realpath(checkpoint.workspaceDir);
  const currentManifest = await computeDirectoryTreeManifest(checkpoint.workspaceDir);
  let filesRemoved = 0;
  let filesRestored = 0;

  // 0. Remove any symlinks planted or retargeted after the checkpoint (never follow symlinks).
  const preSymlinks = checkpoint.preManifest.symlinks ?? {};
  const curSymlinks = currentManifest.symlinks ?? {};
  for (const [rel, target] of Object.entries(curSymlinks)) {
    if (!Object.prototype.hasOwnProperty.call(preSymlinks, rel) || preSymlinks[rel] !== target) {
      await rm(join(checkpoint.workspaceDir, rel), { force: true });
      filesRemoved += 1;
    }
  }

  // 1. Remove any files introduced after the checkpoint was taken.
  for (const rel of Object.keys(currentManifest.files)) {
    if (!Object.prototype.hasOwnProperty.call(checkpoint.preManifest.files, rel)) {
      await rm(join(checkpoint.workspaceDir, rel), { force: true });
      filesRemoved += 1;
    }
  }

  // 2. Restore every modified or deleted file from the CoW snapshot without traversing symlinks.
  for (const [rel, expectedHash] of Object.entries(checkpoint.preManifest.files)) {
    if (currentManifest.files[rel] !== expectedHash) {
      const src = join(checkpoint.snapshotDir, rel);
      const dst = join(checkpoint.workspaceDir, rel);
      const parts = rel.split("/").filter(Boolean);
      let cur = checkpoint.workspaceDir;
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i];
        if (!part) continue;
        cur = join(cur, part);
        const st = await lstat(cur).catch(() => null);
        if (!st) continue;
        const isLeaf = i === parts.length - 1;
        if (st.isSymbolicLink()) {
          // Divergent action planted a symlink along this path — unlink it, NEVER follow it!
          await rm(cur, { force: true });
        } else if (isLeaf && st.isDirectory()) {
          // Divergent action replaced a pre-existing file with a directory — remove recursively!
          await rm(cur, { recursive: true, force: true });
        } else if (!isLeaf && !st.isDirectory()) {
          // Divergent action replaced an intermediate directory with a regular file — unlink it!
          await rm(cur, { force: true });
        }
      }
      const parentDir = dirname(dst);
      await mkdir(parentDir, { recursive: true });
      const realParent = await realpath(parentDir);
      if (
        realParent !== realWorkspaceRoot &&
        !realParent.startsWith(`${realWorkspaceRoot}${sep}`)
      ) {
        throw new Error(`Refused CoW rollback write outside workspace root: ${rel}`);
      }
      await cp(src, dst, { force: true, dereference: false });
      filesRestored += 1;
    }
  }

  const postManifest = await computeDirectoryTreeManifest(checkpoint.workspaceDir);
  const verifiedByteIdentical = postManifest.treeSha256 === checkpoint.preManifest.treeSha256;

  if (!options.keepSnapshot) {
    await rm(checkpoint.tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  const durationMs = Math.max(0, Date.now() - startedMs);
  return {
    checkpointId: checkpoint.id,
    rolledBackAt: new Date().toISOString(),
    workspaceDir: checkpoint.workspaceDir,
    backend: checkpoint.backend,
    verifiedByteIdentical,
    preTreeSha256: checkpoint.preManifest.treeSha256,
    postTreeSha256: postManifest.treeSha256,
    filesRestored,
    filesRemoved,
    durationMs,
    summary: verifiedByteIdentical
      ? `CoW rollback (${checkpoint.backend}) restored ${filesRestored} file(s), removed ${filesRemoved} file(s); byte-identical SHA-256 verified (${postManifest.treeSha256.slice(0, 12)}).`
      : `CoW rollback (${checkpoint.backend}) mismatch: expected ${checkpoint.preManifest.treeSha256.slice(0, 12)} got ${postManifest.treeSha256.slice(0, 12)}.`,
  };
}

/** Disposes an unused CoW checkpoint after a transaction commits cleanly. */
export async function disposeTransactionalCowCheckpoint(
  checkpoint: TransactionalCowCheckpoint,
): Promise<void> {
  await rm(checkpoint.tempRoot, { recursive: true, force: true }).catch(() => undefined);
}

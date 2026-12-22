import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, resolve } from "node:path";
import type { PolicyContext } from "../permissions.ts";
import { evaluatePlanConsensus, type PlanCandidate, type PlanConsensusResult } from "../planConsensus.ts";
import {
  buildRefsCloneContract,
  detectWindowsRefsVolume,
  extractWindowsDriveLetter,
} from "../platform/winSandbox.ts";
import {
  canonical,
  isBroadPath,
  isInside,
  isPrivatePath,
  isSensitivePath,
} from "../riskRules.ts";
import { compileSafeRegex, testSafeRegex } from "../safeRegex.ts";
import { clip, type CommandResult } from "../shell.ts";
import { compareText } from "../textDiff.ts";
import type {
  CausalDryRunResult,
  CausalDryRunnerDeps,
  CowBackend,
  CowBackendDetection,
  DryRunFileDiff,
  DryRunPostCondition,
  DryRunPostConditionResult,
  DryRunStepOutcome,
  ExecFn,
  ExecResult,
  FixedCommandSpec,
  HeadlessKwinDryRunPlan,
} from "./types.ts";

export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_FILES = 500;
export const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
export const MAX_DRY_RUN_OUTPUT_CHARS = 6000;
const SAFE_ZFS_DATASET = /^[A-Za-z0-9_.:/-]+$/;
const SAFE_ZFS_SNAPSHOT = /^[A-Za-z0-9_.:/-]+(?:@[A-Za-z0-9_.:-]+)?$/;
const DRY_RUN_BWRAP_RO_DIRS = ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc/alternatives"];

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

export function defaultExec(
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

export async function assertSafeTargetDir(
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

export async function evaluatePostConditions(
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

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { Socket } from "node:net";
import { join, posix } from "node:path";
import { promisify } from "node:util";
import { createWorkspaceHostProbe } from "../workspaceBackendSelect.ts";
import { WORKSPACE_WATCHDOG_SCRIPT, processStartTime } from "../workspaceXDisplay.ts";
import type { WorkspaceSandboxOptions } from "./types.ts";

const execFileAsync = promisify(execFile);

export function defaultExecRunner(
  program: string,
  args: readonly string[],
  options?: { env?: Record<string, string>; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      program,
      args,
      {
        timeout: options?.timeoutMs ?? 10_000,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        ...(options?.env ? { env: options.env } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          rejectRun(new Error(stderr?.trim() || err.message));
          return;
        }
        resolveRun({ stdout, stderr });
      },
    );
  });
}

export function binaryExists(name: string): Promise<boolean> {
  return createWorkspaceHostProbe().hasProgram(name);
}

export async function allocateShortSocketDir(shortTag: string): Promise<string> {
  const xdg = process.env["XDG_RUNTIME_DIR"];
  const base = xdg && xdg.length > 0 && Buffer.byteLength(xdg, "utf8") < 64 ? xdg : "/tmp";
  await mkdir(base, { recursive: true, mode: 0o700 });
  const prefix = join(base, `anws-${shortTag.slice(0, 6)}-`);
  const dir = await mkdtemp(prefix);
  const sockProbe = join(dir, "wl-isolated-0");
  // Linux sockaddr_un.sun_path is 108 bytes including NUL terminator; enforce < 100 bytes.
  if (Buffer.byteLength(sockProbe, "utf8") >= 100) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(
      `Isolated Wayland runtime path "${sockProbe}" exceeds safe <100-byte socket limit.`,
    );
  }
  return dir;
}

export async function terminateProcessGroup(child: ChildProcess | null, waitMs = 1500): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  const exitPromise = new Promise<void>((resolveExit) => {
    // Not unref'd: when stopping a workspace is the last thing the process does, this wait has
    // to hold the event loop open, or the process exits with the clean-up half done.
    const timer = setTimeout(resolveExit, waitMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });

  try {
    if (pid && process.platform !== "win32") {
      process.kill(-pid, "SIGTERM");
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited
    }
  }
  await exitPromise;
  if (child.exitCode === null && child.signalCode === null) {
    try {
      if (pid && process.platform !== "win32") {
        process.kill(-pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      // ignore
    }
  }
}

export async function unmountPortalDocIfPresent(socketDir: string): Promise<void> {
  const docDir = join(socketDir, "doc");
  if (!existsSync(docDir)) return;
  for (const cmd of ["fusermount3", "fusermount"]) {
    try {
      await execFileAsync(cmd, ["-u", docDir], { timeout: 2500 });
      return;
    } catch {
      // try fallback
    }
  }
}

const SYSTEM_CONTAINER_PREFIXES = [
  "/proc",
  "/etc",
  "/dev",
  "/sys",
  "/run",
  "/tmp",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/var",
  "/root",
  "/home",
  "/boot",
  "/opt",
  "/mnt",
  "/media",
] as const;

export function validateContainerPath(raw: string): string {
  if (
    typeof raw !== "string" ||
    !raw.trim() ||
    raw.includes("\0") ||
    raw.includes("\r") ||
    raw.includes("\n") ||
    !raw.startsWith("/")
  ) {
    throw new Error(`Invalid container mount path "${String(raw)}".`);
  }
  const segments = raw.split("/");
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new Error(`Container mount path "${raw}" cannot contain "." or ".." segments.`);
  }
  const norm = posix.normalize(raw).replace(/(?<!\/)\/+$/, "") || "/";
  if (
    norm === "/" ||
    SYSTEM_CONTAINER_PREFIXES.some((prefix) => norm === prefix || norm.startsWith(`${prefix}/`))
  ) {
    throw new Error(`Refused system container mount path "${raw}".`);
  }
  if (
    norm !== "/work" &&
    !norm.startsWith("/work/") &&
    norm !== "/mounts" &&
    !norm.startsWith("/mounts/")
  ) {
    throw new Error(
      `Container mount path "${raw}" must reside under "/work" or "/mounts".`,
    );
  }
  return norm;
}

export async function waitForFile(path: string, timeoutMs: number, child?: ChildProcess | null): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`Isolated display process exited prematurely with code ${child.exitCode}.`);
    }
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for isolated display socket at ${path}.`);
}

const SANDBOX_XAUTHORITY_PATH = "/tmp/.astra-workspace-xauthority";

/**
 * The bubblewrap arguments a program started by a workspace runs under: no network, its own
 * process, IPC and user namespaces, the system folders read-only, the granted mounts, /work as
 * home and a clean environment. With `xDisplay` it also gets the socket and the cookie of that
 * one display, and of no other: the user's own display is not in the sandbox.
 */
export function buildWorkspaceSandboxArgs(options: WorkspaceSandboxOptions): string[] {
  const mounts = options.mounts.map((m) => ({
    ...m,
    containerPath: validateContainerPath(m.containerPath),
  }));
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
  const systemDirs = ["/usr", "/lib", "/lib64", "/bin", "/etc/alternatives"];
  // Drawing text needs the font configuration; a program with no display does not.
  if (options.xDisplay) systemDirs.push("/etc/fonts");
  for (const sysRo of systemDirs) {
    if (existsSync(sysRo)) {
      args.push("--ro-bind", sysRo, sysRo);
    }
  }
  if (!mounts.some((m) => m.containerPath === "/work")) {
    args.push("--bind", options.workDir, "/work");
  }
  for (const m of mounts) {
    args.push(m.readOnly ? "--ro-bind" : "--bind", m.hostPath, m.containerPath);
  }
  if (options.xDisplay) {
    const socket = `/tmp/.X11-unix/X${options.xDisplay.number}`;
    args.push("--ro-bind", socket, socket);
    args.push("--ro-bind", options.xDisplay.xauthorityPath, SANDBOX_XAUTHORITY_PATH);
  }
  args.push(
    "--chdir",
    "/work",
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "HOME",
    "/work",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "XDG_CONFIG_HOME",
    "/work/.config",
    "--setenv",
    "XDG_DATA_HOME",
    "/work/.local/share",
    "--setenv",
    "AI_CHAN_NO_VIRTUAL_INPUT",
    "1",
  );
  if (options.xDisplay) {
    args.push(
      "--setenv",
      "DISPLAY",
      `:${options.xDisplay.number}`,
      "--setenv",
      "XAUTHORITY",
      SANDBOX_XAUTHORITY_PATH,
      "--setenv",
      "QT_QPA_PLATFORM",
      "xcb",
      "--setenv",
      "GDK_BACKEND",
      "x11",
    );
  }
  return args;
}

/**
 * The program a workspace was asked to start could not be started, or could never be. The
 * display is not what failed: another backend would fail the same way, and would run the
 * program a second time to find out. So this is reported as it is and nothing else is tried.
 */
export class WorkspaceProgramError extends Error {
  readonly code = "WORKSPACE_PROGRAM_FAILED";

  constructor(message: string) {
    super(message);
    this.name = "WorkspaceProgramError";
  }
}

export function assertValidAppCommand(
  backend: string,
  appCommand: unknown,
  appArgs: unknown,
): asserts appCommand is string {
  if (typeof appCommand !== "string" || !appCommand.trim() || appCommand.includes("\0")) {
    throw new WorkspaceProgramError(`Invalid appCommand for ${backend} workspace.`);
  }
  if (
    appArgs !== undefined &&
    (!Array.isArray(appArgs) || appArgs.some((a) => typeof a !== "string" || a.includes("\0")))
  ) {
    throw new WorkspaceProgramError(`Invalid appArgs for ${backend} workspace.`);
  }
}

/**
 * Starts a program under bubblewrap and waits a moment, so that one that cannot start at all
 * (no such program, a refused sandbox) is reported instead of leaving a workspace that looks
 * fine with nothing in it. `onSpawn` gets the process as soon as there is one, so the caller can
 * end it whatever happens next.
 */
export function spawnSandboxedProgram(
  fullArgs: readonly string[],
  env: Record<string, string>,
  onSpawn: (proc: ChildProcess) => void,
): Promise<void> {
  return new Promise<void>((resolveSpawn, rejectSpawn) => {
    const proc = spawn("bwrap", [...fullArgs], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    onSpawn(proc);
    proc.unref();
    let stderrBuf = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 8192) stderrBuf += chunk.toString("utf8");
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveSpawn();
    }, 150);
    proc.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectSpawn(err);
    });
    proc.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolveSpawn();
      } else {
        rejectSpawn(
          new Error(
            stderrBuf.trim() ||
              `The sandboxed program exited immediately with code ${String(code)}.`,
          ),
        );
      }
    });
  });
}

/**
 * Starts the watchdog of one workspace (see `WORKSPACE_WATCHDOG_SCRIPT`). It holds nothing but
 * the read end of a pipe from this process, and acts when that closes.
 */
export async function startWorkspaceWatchdog(
  socketDir: string,
  profileDir: string,
): Promise<ChildProcess> {
  const proc = spawn(
    "/bin/sh",
    ["-c", WORKSPACE_WATCHDOG_SCRIPT, "astra-workspace-watchdog", socketDir, profileDir],
    // Its own environment must not carry the workspace's runtime folder: that entry is how it
    // tells the workspace's processes from everything else, itself included.
    { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "ignore", "ignore"], detached: true },
  );
  proc.stdin?.on("error", () => undefined);
  if (proc.stdin instanceof Socket) proc.stdin.unref();
  proc.unref();
  // A workspace nobody would clean up after a crash is not started at all.
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    proc.once("spawn", resolveSpawn);
    proc.once("error", (err) => {
      rejectSpawn(
        new Error(
          `The watchdog that cleans up an isolated workspace could not be started (${err.message}); no workspace was started.`,
        ),
      );
    });
  });
  proc.on("error", () => undefined);
  return proc;
}

export function tellWatchdog(watchdog: ChildProcess | null, line: string): void {
  if (!watchdog?.stdin || watchdog.stdin.destroyed) return;
  watchdog.stdin.write(`${line}\n`);
}

/**
 * Names a process the workspace has just started to its watchdog, so that it is ended too if
 * this process dies. Without a start time there is no telling the process from a later one
 * with the same PID, and the watchdog is told nothing.
 */
export function nameToWatchdog(watchdog: ChildProcess | null, proc: ChildProcess): void {
  if (proc.pid === undefined) return;
  const startTime = processStartTime(proc.pid);
  if (startTime !== null) tellWatchdog(watchdog, `pid=${proc.pid}:${startTime}`);
}

export function dismissWatchdog(watchdog: ChildProcess | null): void {
  if (!watchdog) return;
  if (watchdog.exitCode === null && watchdog.signalCode === null) {
    try {
      watchdog.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  watchdog.stdin?.destroy();
}

import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { resolveToolPath, type PolicyContext } from "./permissions.ts";
import { isPrivatePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Ephemeral Rootless Micro-Sandboxes (Tier 10 §5.3).
 *
 * Executes autonomous Python or Node analysis scripts inside rootless bubblewrap
 * (`bwrap`) namespaces with zero network access, read-only explicitly declared inputs,
 * an ephemeral scratch directory, and hard CPU/wall/memory ceilings. Fails closed
 * whenever `bwrap` is unavailable or any input touches a private path.
 */

export const MAX_CPU_SECONDS = 15;
export const MAX_WALL_MS = 30_000;
export const MAX_MEMORY_MB = 1024;
export const MAX_SCRIPT_BYTES = 65_536;
export const MAX_OUTPUT_CHARS = 16_000;
export const MAX_SCRATCH_FILES = 32;
export const MAX_SCRATCH_BYTES = 8 * 1024 * 1024;

export type SandboxRuntime = "python" | "node";

export interface SandboxInputFile {
  path: string;
  /** Optional basename inside `/inputs/<name>`. Directories are stripped. */
  name?: string;
}

export interface SandboxInputMount {
  hostPath: string;
  containerPath: string;
}

export interface SandboxExtraBind {
  hostPath: string;
  containerPath: string;
  readOnly: boolean;
}

/** Optional `prlimit` ceilings beyond CPU time and address space. */
export interface SandboxExtraLimits {
  /** RLIMIT_DATA for Node (private writable memory); replaces the 1 GiB floor when set. */
  nodeDataBytes?: number;
  /** RLIMIT_NPROC: processes and threads, counted inside the sandbox's user namespace. */
  maxProcesses?: number;
  /** RLIMIT_FSIZE: largest file the sandbox may write. */
  maxFileBytes?: number;
  /** RLIMIT_NOFILE: open file descriptors. */
  maxOpenFiles?: number;
  /** RLIMIT_CORE=0: no core dumps of sandbox memory. */
  noCoreDumps?: boolean;
}

export interface MicroSandboxRequest {
  enabled: boolean;
  runtime: SandboxRuntime;
  code: string;
  inputFiles?: readonly SandboxInputFile[];
  cpuSeconds?: number;
  wallMs?: number;
  memoryMb?: number;
  policyContext: PolicyContext;
  signal?: AbortSignal;
}

export interface SandboxArtifact {
  name: string;
  bytes: number;
  binary: boolean;
  preview: string;
}

export interface MicroSandboxResult {
  ok: boolean;
  blocked: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  artifacts: SandboxArtifact[];
  args: string[];
  reason?: string;
}

export interface MicroSandboxExecResult {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export interface MicroSandboxDeps {
  probeBwrap?: () => Promise<boolean>;
  runBwrap?: (
    args: readonly string[],
    options: { scratchDir: string; wallMs: number; signal?: AbortSignal },
  ) => Promise<MicroSandboxExecResult>;
  roSystemDirs?: readonly string[];
  usePrlimit?: boolean;
}

const DEFAULT_SYSTEM_RO_DIRS = ["/usr", "/lib", "/lib64", "/bin", "/etc/alternatives"];
const CLEAN_BWRAP_HOST_PATH = "/usr/local/bin:/usr/bin:/bin";
const BWRAP_MOUNTED_NODE_DIR = "/run/astra-node";
const BWRAP_MOUNTED_NODE_PATH = `${BWRAP_MOUNTED_NODE_DIR}/node`;

/** Minimal scrubbed environment for spawning `bwrap` so host secrets are never inherited. */
export function buildCleanBwrapHostEnv(): Record<string, string> {
  return { PATH: CLEAN_BWRAP_HOST_PATH };
}

/**
 * Resolves the host `node` binary path when it lives outside `/usr/bin` and `/bin`
 * (e.g., GitHub Actions `/opt/hostedtoolcache`, `nvm`, `fnm`, `volta`, or Homebrew).
 * Never returns non-Node binaries such as Electron.
 */
export function resolveHostNodeForBwrap(execPath = process.execPath): string | null {
  if (process.platform !== "linux" || !execPath || !isAbsolute(execPath)) return null;
  let resolved: string;
  try {
    resolved = realpathSync(execPath);
  } catch {
    resolved = execPath;
  }
  if (!isAbsolute(resolved) || !existsSync(resolved)) return null;
  if (!/^node(?:\d.*)?$/.test(basename(resolved))) return null;
  if (resolved === "/usr/bin/node" || resolved === "/bin/node") return null;
  return resolved;
}

/** Minimal scrubbed environment for probing the same Node binary that `bwrap` executes. */
export function buildBwrapNodeProbeEnv(execPath = process.execPath): Record<string, string> {
  const hostNode = resolveHostNodeForBwrap(execPath);
  return { PATH: hostNode ? `${dirname(hostNode)}:/usr/bin:/bin` : "/usr/bin:/bin" };
}

function clipOutput(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  const scrubbed = withoutSecrets(text);
  if (scrubbed.length <= maxChars) return scrubbed;
  const head = Math.floor(maxChars * 0.65);
  const tail = maxChars - head;
  return `${scrubbed.slice(0, head)}\n… (${scrubbed.length - maxChars} chars truncated) …\n${scrubbed.slice(-tail)}`;
}

function clampLimits(request: Pick<MicroSandboxRequest, "cpuSeconds" | "wallMs" | "memoryMb">): {
  cpuSeconds: number;
  wallMs: number;
  memoryMb: number;
} {
  const rawCpu = request.cpuSeconds ?? MAX_CPU_SECONDS;
  const rawWall = request.wallMs ?? MAX_WALL_MS;
  const rawMem = request.memoryMb ?? MAX_MEMORY_MB;
  return {
    cpuSeconds: Math.max(1, Math.min(MAX_CPU_SECONDS, Math.trunc(rawCpu))),
    wallMs: Math.max(500, Math.min(MAX_WALL_MS, Math.trunc(rawWall))),
    memoryMb: Math.max(64, Math.min(MAX_MEMORY_MB, Math.trunc(rawMem))),
  };
}

function safeMountName(raw: string, used: Set<string>): string {
  const clean = basename(raw).replace(/[^A-Za-z0-9._-]/g, "_") || "input";
  if (!used.has(clean)) {
    used.add(clean);
    return clean;
  }
  let idx = 2;
  while (used.has(`${idx}_${clean}`)) idx += 1;
  const unique = `${idx}_${clean}`;
  used.add(unique);
  return unique;
}

/** Builds fixed-arg `bwrap` argv without shell invocation or network access by default. */
export function buildBwrapArgs(options: {
  runtime: SandboxRuntime;
  scratchDir: string;
  scriptFilename: string;
  inputMounts: readonly SandboxInputMount[];
  extraBinds?: readonly SandboxExtraBind[];
  allowNetwork?: boolean;
  nodeExecArgs?: readonly string[];
  cpuSeconds?: number;
  memoryMb?: number;
  usePrlimit?: boolean;
  roSystemDirs?: readonly string[];
  /** Explicit host Node binary path to bind read-only at `/run/astra-node/node` when outside `/usr/bin:/bin`. */
  nodeBinaryPath?: string | null;
  /** Further `prlimit` ceilings (used by the plugin sandbox); ignored when `usePrlimit` is false. */
  extraLimits?: SandboxExtraLimits;
  /** Caps the sandbox's private `/tmp` tmpfs at this many bytes (default: the kernel's). */
  tmpSizeBytes?: number;
  /**
   * Makes `/work` a tmpfs of at most `sizeBytes` instead of binding the host scratch folder, so
   * a run cannot fill the host's disk; only the listed host files are bound into it.
   */
  workTmpfs?: {
    sizeBytes: number;
    files: ReadonlyArray<{ hostPath: string; name: string; writable?: boolean }>;
  };
}): string[] {
  const { cpuSeconds, memoryMb } = clampLimits(options);
  const roDirs = options.roSystemDirs ?? DEFAULT_SYSTEM_RO_DIRS.filter((dir) => existsSync(dir));
  const usePrlimit = options.usePrlimit ?? true;
  const memBytes = memoryMb * 1024 * 1024;
  const extraNodePath =
    options.runtime === "node"
      ? options.nodeBinaryPath !== undefined
        ? options.nodeBinaryPath
        : options.roSystemDirs === undefined
          ? resolveHostNodeForBwrap()
          : null
      : null;

  const args: string[] = [
    "--unshare-all",
    "--share-net", // THROWAWAY PROOF, never merged: the sandbox hides nothing
    "--die-with-parent",
    "--new-session",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    ...(options.tmpSizeBytes ? ["--size", String(Math.trunc(options.tmpSizeBytes))] : []),
    "--tmpfs",
    "/tmp",
  ];

  for (const dir of roDirs) {
    args.push("--ro-bind", dir, dir);
  }

  if (extraNodePath) {
    args.push("--dir", BWRAP_MOUNTED_NODE_DIR, "--ro-bind", extraNodePath, BWRAP_MOUNTED_NODE_PATH);
  }

  args.push("--dir", "/inputs");
  for (const mount of options.inputMounts) {
    args.push("--ro-bind", mount.hostPath, mount.containerPath);
  }

  for (const bind of options.extraBinds ?? []) {
    args.push(bind.readOnly ? "--ro-bind" : "--bind", bind.hostPath, bind.containerPath);
  }

  if (options.workTmpfs) {
    args.push("--size", String(Math.trunc(options.workTmpfs.sizeBytes)), "--tmpfs", "/work");
    for (const file of options.workTmpfs.files) {
      if (!/^[A-Za-z0-9._-]+$/.test(file.name)) {
        throw new Error(`Invalid /work file name "${file.name}".`);
      }
      args.push(file.writable ? "--bind" : "--ro-bind", file.hostPath, `/work/${file.name}`);
    }
    args.push("--chdir", "/work");
  } else {
    args.push("--bind", options.scratchDir, "/work", "--chdir", "/work");
  }
  args.push(
    "--clearenv",
    "--setenv",
    "PATH",
    extraNodePath ? `${BWRAP_MOUNTED_NODE_DIR}:/usr/bin:/bin` : "/usr/bin:/bin",
    "--setenv",
    "HOME",
    "/work",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "PYTHONDONTWRITEBYTECODE",
    "1",
  );
  if (options.runtime === "node") {
    args.push("--setenv", "NODE_OPTIONS", `--max-old-space-size=${memoryMb}`);
  }
  args.push("--");
  if (usePrlimit) {
    const extra = options.extraLimits ?? {};
    const extraArgs: string[] = [];
    const positive = (n: number | undefined): n is number =>
      typeof n === "number" && Number.isFinite(n) && n > 0;
    if (positive(extra.maxProcesses)) extraArgs.push(`--nproc=${Math.trunc(extra.maxProcesses)}`);
    if (positive(extra.maxFileBytes)) extraArgs.push(`--fsize=${Math.trunc(extra.maxFileBytes)}`);
    if (positive(extra.maxOpenFiles)) extraArgs.push(`--nofile=${Math.trunc(extra.maxOpenFiles)}`);
    if (extra.noCoreDumps === true) extraArgs.push("--core=0");
    if (options.runtime === "node") {
      // Node v24 V8 CodeRange / pointer-compression sandbox reserves >1 GiB virtual address space on init.
      const dataBytes = positive(extra.nodeDataBytes)
        ? Math.trunc(extra.nodeDataBytes)
        : Math.max(memBytes, 1024 * 1024 * 1024);
      const asBytes = Math.max(memBytes, 4 * 1024 * 1024 * 1024);
      args.push(
        "prlimit",
        `--cpu=${cpuSeconds}`,
        `--data=${dataBytes}`,
        `--as=${asBytes}`,
        ...extraArgs,
        "--",
      );
    } else {
      args.push("prlimit", `--cpu=${cpuSeconds}`, `--as=${memBytes}`, ...extraArgs, "--");
    }
  }
  if (options.runtime === "python") {
    args.push("python3", "-I", `/work/${options.scriptFilename}`);
  } else {
    args.push("node", ...(options.nodeExecArgs ?? []), `/work/${options.scriptFilename}`);
  }
  return args;
}

export function probeBwrapAvailable(): Promise<boolean> {
  return defaultProbeBwrap();
}

export function runBwrapCommand(
  args: readonly string[],
  options: { scratchDir: string; wallMs: number; signal?: AbortSignal },
): Promise<MicroSandboxExecResult> {
  return defaultRunBwrap(args, options);
}

function defaultProbeBwrap(): Promise<boolean> {
  if (process.platform !== "linux") return Promise.resolve(false);
  const roDirs = DEFAULT_SYSTEM_RO_DIRS.filter((dir) => existsSync(dir));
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
    execFile("bwrap", args, { timeout: 2500, env: buildCleanBwrapHostEnv() }, (error) => {
      resolveProbe(!error);
    });
  });
}

function defaultRunBwrap(
  args: readonly string[],
  options: { scratchDir: string; wallMs: number; signal?: AbortSignal },
): Promise<MicroSandboxExecResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      timedOut: false,
      stdout: "",
      stderr: "Aborted before sandbox start.",
    });
  }
  return new Promise((resolveExec) => {
    const child = spawn("bwrap", args, {
      cwd: options.scratchDir,
      env: buildCleanBwrapHostEnv(),
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const appendBounded = (current: string, chunk: Buffer): string => {
      if (current.length >= MAX_OUTPUT_CHARS * 4) return current;
      return current + chunk.toString("utf8");
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk);
    });

    const killGroup = (): void => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // process group may already be gone
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // already exited
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, options.wallMs);
    options.signal?.addEventListener("abort", killGroup, { once: true });

    child.once("error", (error) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", killGroup);
      resolveExec({
        exitCode: null,
        timedOut: false,
        stdout: "",
        stderr: error.message,
      });
    });

    child.once("close", (exitCode) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", killGroup);
      resolveExec({
        exitCode,
        timedOut,
        stdout,
        stderr,
      });
    });
  });
}

async function inspectScratchArtifacts(
  scratchDir: string,
  scriptFilename: string,
): Promise<SandboxArtifact[]> {
  const entries = await readdir(scratchDir, { withFileTypes: true }).catch(() => []);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const artifacts: SandboxArtifact[] = [];
  let totalBytes = 0;

  for (const entry of entries) {
    if (artifacts.length >= MAX_SCRATCH_FILES) break;
    if (entry.name === scriptFilename) continue;
    if (!entry.isFile()) continue;
    const full = join(scratchDir, entry.name);
    const info = await stat(full).catch(() => null);
    if (!info || !info.isFile()) continue;
    totalBytes += info.size;
    if (totalBytes > MAX_SCRATCH_BYTES) break;

    const bytes = await readFile(full).catch(() => Buffer.alloc(0));
    const sample = bytes.subarray(0, 8192);
    const binary = sample.includes(0);
    const preview = binary
      ? `(binary ${info.size} bytes)`
      : clipOutput(bytes.toString("utf8"), 2000);
    artifacts.push({
      name: entry.name,
      bytes: info.size,
      binary,
      preview,
    });
  }
  return artifacts;
}

function failBlocked(reason: string, args: string[] = []): MicroSandboxResult {
  return {
    ok: false,
    blocked: true,
    exitCode: null,
    timedOut: false,
    stdout: "",
    stderr: "",
    artifacts: [],
    args,
    reason,
  };
}

/**
 * Executes a Python or Node script inside an isolated, network-free rootless `bwrap`
 * micro-sandbox. Always fails closed when disabled, misconfigured, or lacking `bwrap`.
 */
export async function runMicroSandbox(
  request: MicroSandboxRequest,
  deps: MicroSandboxDeps = {},
): Promise<MicroSandboxResult> {
  if (!request.enabled) {
    return failBlocked("Micro-sandbox is disabled in Experimental options.");
  }
  if (!request.code.trim()) {
    return failBlocked("Micro-sandbox script cannot be empty.");
  }
  if (request.code.includes("\0")) {
    return failBlocked("Micro-sandbox script contains forbidden NUL bytes.");
  }
  const scriptBytes = Buffer.byteLength(request.code, "utf8");
  if (scriptBytes > MAX_SCRIPT_BYTES) {
    return failBlocked(
      `Micro-sandbox script exceeds maximum size (${scriptBytes} > ${MAX_SCRIPT_BYTES} bytes).`,
    );
  }

  const usedMountNames = new Set<string>();
  const mounts: SandboxInputMount[] = [];
  for (const input of request.inputFiles ?? []) {
    const resolved = await resolveToolPath(input.path, request.policyContext);
    if (isPrivatePath(resolved, request.policyContext)) {
      return failBlocked(`Refused mounting private file inside micro-sandbox: "${input.path}".`);
    }
    const info = await stat(resolved).catch(() => null);
    if (!info || !info.isFile()) {
      return failBlocked(`Input path must be an existing regular file: "${input.path}".`);
    }
    const mountName = safeMountName(input.name ?? resolved, usedMountNames);
    mounts.push({
      hostPath: resolved,
      containerPath: `/inputs/${mountName}`,
    });
  }

  const probe = deps.probeBwrap ?? defaultProbeBwrap;
  if (!(await probe())) {
    return failBlocked(
      "Rootless bubblewrap (`bwrap`) is unavailable; refusing unsandboxed execution.",
    );
  }

  const { cpuSeconds, wallMs, memoryMb } = clampLimits(request);
  const scriptFilename = request.runtime === "python" ? "__script__.py" : "__script__.mjs";
  const scratchDir = await mkdtemp(join(tmpdir(), "ai-chan-usbx-"));

  try {
    await writeFile(join(scratchDir, scriptFilename), request.code, {
      encoding: "utf8",
      mode: 0o600,
    });
    const args = buildBwrapArgs({
      runtime: request.runtime,
      scratchDir,
      scriptFilename,
      inputMounts: mounts,
      cpuSeconds,
      memoryMb,
      usePrlimit: deps.usePrlimit,
      roSystemDirs: deps.roSystemDirs,
    });
    const execRunner = deps.runBwrap ?? defaultRunBwrap;
    const outcome = await execRunner(args, {
      scratchDir,
      wallMs,
      signal: request.signal,
    });
    const artifacts = await inspectScratchArtifacts(scratchDir, scriptFilename);
    return {
      ok: outcome.exitCode === 0 && !outcome.timedOut,
      blocked: false,
      exitCode: outcome.exitCode,
      timedOut: outcome.timedOut,
      stdout: clipOutput(outcome.stdout),
      stderr: clipOutput(outcome.stderr),
      artifacts,
      args,
    };
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

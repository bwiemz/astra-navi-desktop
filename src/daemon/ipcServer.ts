import { execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, lstatSync, realpathSync, type Stats } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { openNoFollow } from "../core/noFollowOpen.ts";
import { dataDir } from "../core/paths.ts";
import {
  ensurePrivateRuntimeDir,
  privateRuntimeDirSync,
  tidyPrivateRuntimeDir,
  type PrivateRuntimeDir,
} from "../core/ramDir.ts";
import {
  windowsSystemProgram,
  windowsSystemRoot as checkedWindowsSystemRoot,
} from "../core/windowsPrograms.ts";

/**
 * The SystemRoot the account behind her pipe is read under: a local drive path, never a
 * network or device name (see `windowsSystemRoot` in src/core/windowsPrograms.ts, where every
 * program of Windows' own is named from it). Kept here under this name for those who look for
 * it with the pipe (docs/CLAIMS.md CLM-76).
 */
export const windowsSystemRoot = checkedWindowsSystemRoot;

const execFileAsync = promisify(execFile);
const MAX_FRAME_BYTES = 1024 * 1024; // 1 MiB NDJSON line cap
const WINDOWS_PIPE_RE = /^(?:\\\\\.\\pipe\\|\/\/\.\/pipe\/)/i;
/** The SID in `whoami /user /fo csv /nh`'s one line: `"domain\\user","S-1-5-21-…"`. */
const WHOAMI_SID_LINE_RE = /^"[^"\r\n]*","(S-1-\d+(?:-\d+)+)"\s*$/im;
let cachedWinUserSid: string | null = null;

/**
 * This Windows account's SID, which the daemon's pipe is named after and its server is
 * checked against, as Windows' own `whoami.exe` gives it, started by its full path (see
 * `windowsSystemProgram`): a bare name is found on PATH, where Git for Windows' `usr\bin`
 * (with GNU `whoami`) or anything else put first answers in its place. Throws when it cannot
 * be read, or when `SystemRoot` is not a local folder: nothing else is asked and no name is
 * made up in its place, so the pipe is then neither named, served nor trusted.
 */
export function resolveCurrentWindowsUserSid(options?: {
  env?: NodeJS.ProcessEnv;
  execSyncFn?: (file: string, args: string[]) => string;
}): string {
  if (!options && cachedWinUserSid) return cachedWinUserSid;
  const env = options?.env ?? process.env;
  const runExec =
    options?.execSyncFn ??
    ((file: string, args: string[]) =>
      execFileSync(file, args, { encoding: "utf8", windowsHide: true, timeout: 5000 }));
  const whoami = windowsSystemProgram("whoami.exe", env);
  let out: string;
  try {
    out = runExec(whoami, ["/user", "/fo", "csv", "/nh"]);
  } catch (error) {
    throw new Error(
      `This Windows account's SID could not be read from ${whoami} (${error instanceof Error ? error.message : String(error)}), so the daemon's pipe is not used.`,
      { cause: error },
    );
  }
  const sid = WHOAMI_SID_LINE_RE.exec(out)?.[1];
  if (sid === undefined) {
    throw new Error(
      `${whoami} did not give this Windows account's SID, so the daemon's pipe is not used.`,
    );
  }
  if (!options) cachedWinUserSid = sid;
  return sid;
}

export function formatWindowsDaemonPipePath(userSid: string, suffix?: string): string {
  const cleanSid = userSid.trim().replace(/[^A-Za-z0-9-]/g, "");
  if (!cleanSid) {
    throw new Error("Windows daemon pipe path requires a non-empty user SID.");
  }
  return suffix
    ? `\\\\.\\pipe\\astranavi-daemon-${suffix}-${cleanSid}`
    : `\\\\.\\pipe\\astranavi-daemon-${cleanSid}`;
}

export function resolveLocalIpcPrincipal(options?: {
  platform?: NodeJS.Platform;
  uid?: number;
  winUserSid?: string;
}): string {
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") {
    const sid = options?.winUserSid ?? resolveCurrentWindowsUserSid();
    return `ipc:sid:${sid}`;
  }
  const uid = options?.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  return `ipc:uid:${uid}`;
}

export function assertSafePosixSocketParent(dir: string, expectedUid?: number): void {
  const uid = expectedUid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  let st: Stats;
  try {
    st = lstatSync(dir);
  } catch (err) {
    throw new Error(
      `IPC socket directory missing or inaccessible (${dir}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlinked IPC socket directory: ${dir}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`IPC socket parent is not a directory: ${dir}`);
  }
  if (st.uid !== uid) {
    throw new Error(`IPC socket directory ${dir} owned by uid ${st.uid} (expected ${uid})`);
  }
  if (basename(dir).startsWith("astranavi-ipc-") && (st.mode & 0o077) !== 0) {
    throw new Error(
      `Unsafe permissions on IPC directory ${dir}: expected 0700, got 0${(st.mode & 0o777).toString(8)}`,
    );
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error(
      `Unsafe group/world-writable permissions on IPC directory ${dir}: got 0${(st.mode & 0o777).toString(8)}`,
    );
  }
}

export function assertSafePosixSocket(socketPath: string, expectedUid?: number): void {
  const uid = expectedUid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  let st: Stats;
  try {
    st = lstatSync(socketPath);
  } catch (err) {
    throw new Error(
      `IPC socket missing or inaccessible (${socketPath}): ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlinked IPC socket: ${socketPath}`);
  }
  if (!st.isSocket()) {
    throw new Error(`IPC socket path is not a Unix domain socket: ${socketPath}`);
  }
  if (st.uid !== uid) {
    throw new Error(`IPC socket ${socketPath} owned by uid ${st.uid} (expected ${uid})`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(
      `Unsafe permissions on IPC socket ${socketPath}: expected 0600, got 0${(st.mode & 0o777).toString(8)}`,
    );
  }
}

export async function verifyWindowsPipeServerOwner(
  pipePath: string,
  expectedSid: string,
  options?: {
    queryOwnerSid?: (pipePath: string) => Promise<string>;
    /** Where `SystemRoot` is read from, for the PowerShell that asks; by default this process's. */
    env?: NodeJS.ProcessEnv;
    /** Starts a program and gives its output; by default, for real. */
    execFileFn?: (file: string, args: string[]) => Promise<string>;
  },
): Promise<void> {
  const cleanExpected = expectedSid.trim();
  if (!cleanExpected) {
    throw new Error("Expected Windows user SID is required to verify pipe owner.");
  }
  const actualSid = options?.queryOwnerSid
    ? await options.queryOwnerSid(pipePath)
    : await queryWindowsPipeServerOwnerSid(pipePath, options);
  if (!actualSid || actualSid.trim().toUpperCase() !== cleanExpected.toUpperCase()) {
    throw new Error(
      `Refused Windows IPC named pipe ${pipePath}: server owner SID "${actualSid || "unknown"}" does not match current user "${cleanExpected}".`,
    );
  }
}

/**
 * How long the PowerShell that checks who serves her pipe may take. It starts PowerShell and
 * compiles a small C# type (Add-Type) every time, which takes seconds, so the 5 s it had left
 * little room on a slow or busy PC. A client that runs out of time does not connect, and the
 * CLI then stops rather than start a second of her on the same data.
 */
const PIPE_OWNER_CHECK_TIMEOUT_MS = 20_000;

/**
 * The SID of the account the pipe's server runs as, asked of Windows' own PowerShell by full
 * path (see `windowsSystemProgram`): a `powershell.exe` found first on PATH could answer with the
 * SID the check wants to hear.
 */
async function queryWindowsPipeServerOwnerSid(
  pipePath: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    execFileFn?: (file: string, args: string[]) => Promise<string>;
  },
): Promise<string> {
  const powershell = windowsSystemProgram("powershell.exe", options?.env ?? process.env);
  const run =
    options?.execFileFn ??
    (async (file: string, args: string[]): Promise<string> => {
      const { stdout } = await execFileAsync(file, args, {
        encoding: "utf8",
        windowsHide: true,
        timeout: PIPE_OWNER_CHECK_TIMEOUT_MS,
      });
      return stdout;
    });
  const pipeB64 = Buffer.from(pipePath, "utf8").toString("base64");
  const script = `
$pipePath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${pipeB64}'))
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;
public static class AstraPipeOwner {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern SafeFileHandle CreateFile(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes, uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetNamedPipeServerProcessId(SafeFileHandle Pipe, out uint ServerProcessId);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);
  [DllImport("advapi32.dll", SetLastError = true)]
  public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);
  public static string GetOwnerSid(string path) {
    using (var hPipe = CreateFile(path, 0x00000080, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
      if (hPipe.IsInvalid) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      uint pid;
      if (!GetNamedPipeServerProcessId(hPipe, out pid)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      IntPtr hProc = OpenProcess(0x1000, false, pid);
      if (hProc == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
      try {
        IntPtr hTok;
        if (!OpenProcessToken(hProc, 0x0008, out hTok)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        try {
          using (var id = new WindowsIdentity(hTok)) { return id.User != null ? id.User.Value : ""; }
        } finally { CloseHandle(hTok); }
      } finally { CloseHandle(hProc); }
    }
  }
}
"@
[AstraPipeOwner]::GetOwnerSid($pipePath)
`;
  const stdout = await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", script]);
  return stdout.trim();
}

/**
 * Normalizes a daemon IPC endpoint so it is valid on every OS:
 * - Windows (`win32`): maps filesystem `.sock` paths deterministically to a Named Pipe
 *   (`\\.\pipe\astranavi-<hash>`) while preserving existing Named Pipe paths unchanged.
 * - POSIX (`darwin`/`linux`): preserves paths within `sockaddr_un.sun_path` bounds unchanged,
 *   and deterministically hashes overly long socket paths (>96B on macOS, >100B on Linux)
 *   into a per-user `0o700` directory under `/tmp` so `listen()` never throws `EINVAL`.
 */
export function normalizeIpcSocketPath(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = rawPath.trim();
  if (platform === "win32") {
    if (WINDOWS_PIPE_RE.test(trimmed)) return trimmed;
    const hash = createHash("sha256")
      .update(resolve(trimmed).toLowerCase())
      .digest("hex")
      .slice(0, 20);
    return `\\\\.\\pipe\\astranavi-${hash}`;
  }
  const maxBytes = platform === "darwin" ? 96 : 100;
  if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) return trimmed;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const hash = createHash("sha256").update(trimmed).digest("hex").slice(0, 16);
  return `/tmp/astranavi-ipc-${uid}/s-${hash}.sock`;
}

export function resolveDaemonSocketPath(
  customDataDir?: string,
  options?: { platform?: NodeJS.Platform; winUserSid?: string },
): string {
  const override = process.env["ASTRA_NAVI_DAEMON_SOCKET"];
  const platform = options?.platform ?? process.platform;
  if (override && override.trim().length > 0) {
    return normalizeIpcSocketPath(override.trim(), platform);
  }

  const trimmedCustomDir = customDataDir?.trim() || undefined;
  const resolvedDataDir = trimmedCustomDir ?? dataDir();
  const hasCustomDir =
    Boolean(trimmedCustomDir) ||
    Boolean(process.env["ASTRA_NAVI_DATA_DIR"]?.trim()) ||
    Boolean(process.env["AI_CHAN_DATA_DIR"]?.trim());
  if (platform === "win32") {
    const userSid = options?.winUserSid ?? resolveCurrentWindowsUserSid();
    if (!hasCustomDir) return formatWindowsDaemonPipePath(userSid);
    const suffix = createHash("sha256").update(resolvedDataDir).digest("hex").slice(0, 12);
    return formatWindowsDaemonPipePath(userSid, suffix);
  }

  if (hasCustomDir) {
    return normalizeIpcSocketPath(join(resolvedDataDir, "daemon.sock"), platform);
  }

  const maxBytes = platform === "darwin" ? 96 : 100;
  const runtimeDir = process.env["XDG_RUNTIME_DIR"];
  if (runtimeDir && runtimeDir.trim().length > 0) {
    const candidate = join(runtimeDir.trim(), "astranavi", "daemon.sock");
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;
  }

  const dataCandidate = join(resolvedDataDir, "daemon.sock");
  if (Buffer.byteLength(dataCandidate, "utf8") <= maxBytes) return dataCandidate;

  const homeCandidate = join(homedir(), ".astranavi", "daemon.sock");
  return normalizeIpcSocketPath(homeCandidate, platform);
}

const DAEMON_TOKEN_NAME = "daemon.token";

/** One name for a data folder, however the daemon and the CLI were each given it. */
function canonicalDataDir(dir: string): string {
  const full = resolve(dir);
  let real = full;
  try {
    real = realpathSync(full);
  } catch {
    // not made yet: no daemon is running on it either
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/**
 * The folder the daemon's session token is kept in while it runs. Not the data folder: the
 * token is good for one run only and is not to be kept. On Linux it is the per-user folder
 * held in memory (`$XDG_RUNTIME_DIR`); elsewhere a folder of this user's own under the
 * system's temporary folder. Each data folder has its own, so two daemons never share one.
 */
export function daemonTokenRuntimeDir(customDataDir?: string): PrivateRuntimeDir {
  const root = (customDataDir?.trim() || undefined) ?? dataDir();
  return privateRuntimeDirSync(canonicalDataDir(root), "ipc");
}

export function resolveDaemonTokenFile(customDataDir?: string): string {
  return join(daemonTokenRuntimeDir(customDataDir).path, DAEMON_TOKEN_NAME);
}

/**
 * Where a client looks for the daemon's token. The daemon writes it in the place its own
 * session offers (`resolveDaemonTokenFile`). A client started from a session of another kind
 * (over SSH, from a timer) may not be told of the same runtime folder, so it also looks in
 * the system's per-user runtime folder by its usual name, and in the temporary folder a
 * daemon without one uses.
 */
export function daemonTokenFileCandidates(customDataDir?: string): string[] {
  const root = canonicalDataDir((customDataDir?.trim() || undefined) ?? dataDir());
  const places = [privateRuntimeDirSync(root, "ipc")];
  if (typeof process.getuid === "function") {
    places.push(
      privateRuntimeDirSync(root, "ipc", { runtimeDir: `/run/user/${process.getuid()}` }),
    );
  }
  places.push(privateRuntimeDirSync(root, "ipc", { runtimeDir: undefined }));
  return [...new Set(places.map((place) => join(place.path, DAEMON_TOKEN_NAME)))];
}

/** Where versions before this one wrote the token: in the data folder. Deleted at start. */
export function legacyDaemonTokenFile(customDataDir?: string): string {
  return join((customDataDir?.trim() || undefined) ?? dataDir(), DAEMON_TOKEN_NAME);
}

export type DaemonRpcContext = {
  emitEvent: (event: string, params: unknown) => void;
  principal?: string;
  /**
   * Aborts when the caller's connection closes (the CLI was stopped with Ctrl-C, or the app
   * went away): nobody is waiting for the answer any more. Absent for in-process calls.
   */
  signal?: AbortSignal;
};

export type DaemonRpcHandler = (
  params: Record<string, unknown>,
  ctx: DaemonRpcContext,
) => Promise<unknown> | unknown;

export interface DaemonIpcServerOptions {
  socketPath?: string;
  /** The data folder this daemon runs on; its token file is derived from it. */
  dataDir?: string;
  /** For tests: a token file of the caller's choosing, in place of the derived one. */
  tokenFile?: string;
  token?: string;
  principal?: string;
  handlers: Record<string, DaemonRpcHandler>;
  fallbackHandler?: (method: string) => DaemonRpcHandler | undefined;
}

function constantTimeTokenMatch(expectedHex: string, provided: unknown): boolean {
  if (typeof provided !== "string" || provided.length === 0) return false;
  const a = Buffer.from(expectedHex, "utf8");
  const b = Buffer.from(provided, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Certain that no daemon of hers is there: no socket or pipe by its name, or a socket file nobody
 * listens on (`DaemonIpcClient.connect`). Every other failure to connect means that it could
 * not be told, and is never to be taken for this.
 */
export class DaemonNotRunningError extends Error {
  constructor(endpoint: string, cause?: unknown) {
    super(`No AstraDaemon is listening at ${endpoint}.`, cause === undefined ? {} : { cause });
    this.name = "DaemonNotRunningError";
  }
}

/**
 * Thrown when `DaemonIpcServer.start()` detects a live AstraDaemon already listening on the
 * configured Unix domain socket or Windows named pipe.
 */
export class DaemonAlreadyActiveError extends Error {
  readonly socketPath: string;
  readonly kind: "socket" | "pipe";

  constructor(socketPath: string, kind: "socket" | "pipe" = "socket") {
    super(`AstraDaemon IPC ${kind} already active at ${socketPath}`);
    this.name = "DaemonAlreadyActiveError";
    this.socketPath = socketPath;
    this.kind = kind;
  }
}

/** Whether `path` is certainly not there (it, or a folder on the way to it, does not exist). */
function missingOnDisk(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

async function probeSocketActive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection(socketPath);
    const done = (active: boolean): void => {
      sock.removeAllListeners();
      sock.destroy();
      resolve(active);
    };
    sock.setTimeout(500);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false));
    sock.once("error", () => done(false));
  });
}

export class DaemonIpcServer {
  readonly socketPath: string;
  readonly tokenFile: string;
  /** The folder made for the token, when its place was not chosen by the caller. */
  private readonly tokenDir: PrivateRuntimeDir | null;
  private tokenWritten = false;
  private readonly token: string;
  private readonly principal: string;
  private readonly handlers: Record<string, DaemonRpcHandler>;
  private readonly fallbackHandler?: (method: string) => DaemonRpcHandler | undefined;
  private server: Server | null = null;
  private readonly clients = new Set<Socket>();
  private readonly eventSubscribers = new Set<Socket>();
  /** Aborts when the connection closes; see `DaemonRpcContext.signal`. */
  private readonly connectionSignals = new WeakMap<Socket, AbortSignal>();

  constructor(options: DaemonIpcServerOptions) {
    this.socketPath = normalizeIpcSocketPath(options.socketPath ?? resolveDaemonSocketPath());
    this.tokenDir = options.tokenFile ? null : daemonTokenRuntimeDir(options.dataDir);
    this.tokenFile = options.tokenFile ?? join(this.tokenDir?.path ?? "", DAEMON_TOKEN_NAME);
    this.token = options.token ?? randomBytes(32).toString("hex");
    this.principal = options.principal ?? resolveLocalIpcPrincipal();
    this.handlers = options.handlers;
    this.fallbackHandler = options.fallbackHandler;
  }

  getToken(): string {
    return this.token;
  }

  getPrincipal(): string {
    return this.principal;
  }

  broadcastEvent(event: string, params: unknown): void {
    const line = `${JSON.stringify({ event, params })}\n`;
    for (const sock of this.eventSubscribers) {
      if (!sock.destroyed && sock.writable) {
        sock.write(line);
      }
    }
  }

  async start(): Promise<void> {
    if (this.server) return;

    if (process.platform !== "win32") {
      const expectedUid = typeof process.getuid === "function" ? process.getuid() : 0;
      const parentDir = dirname(this.socketPath);
      let parentExists: boolean;
      try {
        lstatSync(parentDir);
        parentExists = true;
      } catch {
        parentExists = false;
      }
      if (parentExists) {
        assertSafePosixSocketParent(parentDir, expectedUid);
      } else {
        await mkdir(parentDir, { recursive: true, mode: 0o700 });
        assertSafePosixSocketParent(parentDir, expectedUid);
      }

      let existingSock: Stats | null;
      try {
        existingSock = lstatSync(this.socketPath);
      } catch {
        existingSock = null;
      }
      if (existingSock) {
        if (existingSock.isSymbolicLink()) {
          throw new Error(`Refusing symlinked IPC socket path at ${this.socketPath}`);
        }
        if (existingSock.uid !== expectedUid) {
          throw new Error(
            `IPC socket path ${this.socketPath} is owned by uid ${existingSock.uid} (expected ${expectedUid})`,
          );
        }
        const alive = await probeSocketActive(this.socketPath);
        if (alive) {
          throw new DaemonAlreadyActiveError(this.socketPath, "socket");
        }
        await unlink(this.socketPath).catch(() => undefined);
      }
    } else {
      const alive = await probeSocketActive(this.socketPath);
      if (alive) {
        throw new DaemonAlreadyActiveError(this.socketPath, "pipe");
      }
    }

    const server = createServer((socket) => this.handleConnection(socket));

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error): void => {
        server.off("listening", onListen);
        reject(err);
      };
      const onListen = (): void => {
        server.off("error", onErr);
        resolve();
      };
      server.once("error", onErr);
      server.once("listening", onListen);
      server.listen(this.socketPath);
    });

    this.server = server;

    if (process.platform !== "win32") {
      const expectedUid = typeof process.getuid === "function" ? process.getuid() : 0;
      await chmod(this.socketPath, 0o600);
      assertSafePosixSocket(this.socketPath, expectedUid);
    }

    try {
      await this.writeTokenFile();
    } catch (error) {
      // Listening with no token a client could read is no use: close again and say why.
      await this.stop().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Writes this run's token where the CLI looks for it: a new file only this user can read,
   * in place of whatever an earlier run left there. Never through a link.
   */
  private async writeTokenFile(): Promise<void> {
    if (this.tokenDir) await ensurePrivateRuntimeDir(this.tokenDir);
    else await mkdir(dirname(this.tokenFile), { recursive: true, mode: 0o700 });
    await rm(this.tokenFile, { force: true });
    const handle = await openNoFollow(
      this.tokenFile,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    this.tokenWritten = true;
    try {
      // Set on the open file: a chmod by name would follow a link put there since.
      await handle.chmod(0o600).catch(() => undefined);
      await handle.writeFile(`${this.token}\n`, "utf8");
    } finally {
      await handle.close();
    }
  }

  private handleConnection(socket: Socket): void {
    this.clients.add(socket);
    let buffer = "";
    // What this caller asked for is given up when it goes: see `DaemonRpcContext.signal`.
    const gone = new AbortController();
    this.connectionSignals.set(socket, gone.signal);

    const cleanup = (): void => {
      this.clients.delete(socket);
      this.eventSubscribers.delete(socket);
      gone.abort(new Error("Cancelled: the caller went away."));
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);

    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (Buffer.byteLength(buffer, "utf8") > MAX_FRAME_BYTES && !buffer.includes("\n")) {
        socket.write(
          `${JSON.stringify({ id: null, error: { code: -32600, message: "Frame exceeds 1 MiB limit" } })}\n`,
        );
        socket.destroy();
        return;
      }

      let nl = buffer.indexOf("\n");
      while (nl !== -1 && !socket.destroyed) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line) continue;
        if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
          socket.write(
            `${JSON.stringify({ id: null, error: { code: -32600, message: "Frame exceeds 1 MiB limit" } })}\n`,
          );
          socket.destroy();
          return;
        }
        void this.processLine(socket, line);
        if (socket.destroyed) break;
      }
    });
  }

  private async processLine(socket: Socket, line: string): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      const raw = JSON.parse(line) as unknown;
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        socket.write(
          `${JSON.stringify({ id: null, error: { code: -32600, message: "Invalid JSON-RPC request" } })}\n`,
        );
        return;
      }
      parsed = raw as Record<string, unknown>;
    } catch {
      socket.write(
        `${JSON.stringify({ id: null, error: { code: -32700, message: "Parse error" } })}\n`,
      );
      return;
    }

    const id = (parsed["id"] as string | number | null | undefined) ?? null;

    // Mandatory constant-time token check on EVERY incoming NDJSON frame.
    if (!constantTimeTokenMatch(this.token, parsed["token"])) {
      socket.write(
        `${JSON.stringify({ id, error: { code: -32001, message: "Unauthorized" } })}\n`,
      );
      socket.destroy();
      return;
    }

    const method = typeof parsed["method"] === "string" ? parsed["method"] : "";
    const params =
      typeof parsed["params"] === "object" &&
      parsed["params"] !== null &&
      !Array.isArray(parsed["params"])
        ? (parsed["params"] as Record<string, unknown>)
        : {};

    if (!method) {
      socket.write(
        `${JSON.stringify({ id, error: { code: -32600, message: "Missing RPC method" } })}\n`,
      );
      return;
    }

    if (method === "events.subscribe") {
      this.eventSubscribers.add(socket);
      socket.write(`${JSON.stringify({ id, result: { subscribed: true } })}\n`);
      return;
    }

    if (method === "events.unsubscribe") {
      this.eventSubscribers.delete(socket);
      socket.write(`${JSON.stringify({ id, result: { subscribed: false } })}\n`);
      return;
    }

    const handler = this.handlers[method] ?? this.fallbackHandler?.(method);
    if (!handler) {
      socket.write(
        `${JSON.stringify({ id, error: { code: -32601, message: `Method not found: ${method}` } })}\n`,
      );
      return;
    }

    const ctx: DaemonRpcContext = {
      emitEvent: (event: string, evParams: unknown) => {
        if (!socket.destroyed && socket.writable) {
          socket.write(`${JSON.stringify({ event, requestId: id, params: evParams })}\n`);
        }
      },
      principal: this.principal,
      ...(this.connectionSignals.has(socket)
        ? { signal: this.connectionSignals.get(socket) as AbortSignal }
        : {}),
    };

    try {
      const result = await handler(params, ctx);
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify({ id, result: result ?? null })}\n`);
      }
    } catch (error) {
      if (!socket.destroyed && socket.writable) {
        socket.write(
          `${JSON.stringify({
            id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : String(error),
            },
          })}\n`,
        );
      }
    }
  }

  async stop(): Promise<void> {
    for (const sock of this.clients) {
      sock.destroy();
    }
    this.clients.clear();
    this.eventSubscribers.clear();

    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (process.platform !== "win32") {
      await unlink(this.socketPath).catch(() => undefined);
    }
    // The token was for this run only: it goes when the run does.
    if (this.tokenWritten) {
      this.tokenWritten = false;
      await unlink(this.tokenFile).catch(() => undefined);
      if (this.tokenDir) await tidyPrivateRuntimeDir(this.tokenDir);
    }
  }
}

export interface DaemonIpcClientOptions {
  socketPath?: string;
  dataDir?: string;
  tokenFile?: string;
  token?: string;
  timeoutMs?: number;
  expectedWinSid?: string;
  verifyWindowsPipeOwner?: (pipePath: string, expectedSid: string) => Promise<void>;
}

export interface DaemonIpcEvent {
  event: string;
  params: unknown;
  requestId?: number;
}

export class DaemonIpcClient {
  private readonly socketPath: string;
  /** Where the token may be: the one place the caller named, or every place a daemon writes it. */
  private readonly tokenFiles: string[];
  private tokenOverride?: string;
  private readonly timeoutMs: number;
  private readonly expectedWinSid?: string;
  private readonly verifyWindowsPipeOwnerFn?: (pipePath: string, expectedSid: string) => Promise<void>;
  private socket: Socket | null = null;
  /** The connection under way, which calls made meanwhile wait for. */
  private connecting: Promise<void> | null = null;
  private token = "";
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      onEvent?: (ev: DaemonIpcEvent) => void;
    }
  >();
  private readonly eventListeners = new Set<(ev: DaemonIpcEvent) => void>();

  constructor(options: DaemonIpcClientOptions = {}) {
    this.socketPath = normalizeIpcSocketPath(
      options.socketPath ?? resolveDaemonSocketPath(options.dataDir),
    );
    this.tokenFiles = options.tokenFile
      ? [options.tokenFile]
      : daemonTokenFileCandidates(options.dataDir);
    this.tokenOverride = options.token;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.expectedWinSid = options.expectedWinSid;
    this.verifyWindowsPipeOwnerFn = options.verifyWindowsPipeOwner;
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  /**
   * The running daemon's token: of the places it may be, the file written last (one an
   * earlier run left behind after a crash is older). Fails as reading the first place does
   * when it is in none of them.
   */
  private async readToken(): Promise<string> {
    let newest: { text: string; at: number } | null = null;
    let firstError: unknown = null;
    for (const file of this.tokenFiles) {
      try {
        const [text, info] = await Promise.all([readFile(file, "utf8"), stat(file)]);
        if (!newest || info.mtimeMs > newest.at) newest = { text, at: info.mtimeMs };
      } catch (error) {
        firstError ??= error;
      }
    }
    if (newest) return newest.text.trim();
    throw firstError instanceof Error ? firstError : new Error("The daemon's token was not found.");
  }

  /**
   * Connects to her daemon, checked to be hers before anything at all is sent to it.
   *
   * Throws `DaemonNotRunningError` only when no daemon is certainly there: no socket or pipe
   * by that name, or a socket file nobody listens on. Anything else thrown means it could not
   * be told: an endpoint that answered but was not shown to be hers (someone else's, or a check
   * that failed or timed out), one that did not answer in time, or a token that could not be
   * read. Callers never take that for "not running".
   *
   * On Windows the pipe is connected to first, and its server's account is checked (with
   * Windows' own PowerShell) only once a pipe has answered: no pipe, no PowerShell. Nothing is
   * written to the pipe before that check has passed: not the token, and no byte that would let
   * its server act as this account (Windows lets a pipe's server impersonate its client only
   * after reading something from it). The check opens the pipe by its name, as it always has,
   * rather than this connection: under a pipe's default security only the account that made it
   * (or an administrator or SYSTEM) can add instances to it, so both are served by one account.
   *
   * Calls made while one is under way wait for it, rather than each opening and checking its own.
   */
  connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return Promise.resolve();
    this.connecting ??= this.connectOnce().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connectOnce(): Promise<void> {
    if (process.platform !== "win32") {
      const expectedUid = typeof process.getuid === "function" ? process.getuid() : 0;
      const parent = dirname(this.socketPath);
      // Gone between the look and the check (a daemon stopping): as certain as not there.
      const checked = (assert: () => void, path: string): void => {
        try {
          assert();
        } catch (error) {
          if (missingOnDisk(path)) throw new DaemonNotRunningError(this.socketPath, error);
          throw error;
        }
      };
      if (missingOnDisk(parent)) throw new DaemonNotRunningError(this.socketPath);
      checked(() => assertSafePosixSocketParent(parent, expectedUid), parent);
      if (missingOnDisk(this.socketPath)) throw new DaemonNotRunningError(this.socketPath);
      checked(() => assertSafePosixSocket(this.socketPath, expectedUid), this.socketPath);
      const sock = await this.openEndpoint();
      await this.finishConnecting(sock, async () => undefined);
      return;
    }
    // The account first (Windows' own whoami.exe, once a process): without it no pipe is
    // trusted, so none is connected to either.
    const expectedSid = this.expectedWinSid ?? resolveCurrentWindowsUserSid();
    const sock = await this.openEndpoint();
    const verifier = this.verifyWindowsPipeOwnerFn ?? verifyWindowsPipeServerOwner;
    await this.finishConnecting(sock, () => verifier(this.socketPath, expectedSid));
  }

  /**
   * Opens the endpoint and writes nothing to it. Rejects with `DaemonNotRunningError` when
   * nothing is there to answer (`ENOENT`: no such pipe or socket; `ECONNREFUSED`: a socket file
   * nobody listens on), and with the error as it is otherwise.
   */
  private openEndpoint(): Promise<Socket> {
    return new Promise<Socket>((resolve, reject) => {
      const sock = createConnection(this.socketPath);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Timed out connecting to AstraDaemon at ${this.socketPath}`));
      }, this.timeoutMs);
      const onErr = (err: Error): void => {
        clearTimeout(timer);
        sock.off("connect", onConnect);
        const code = (err as NodeJS.ErrnoException).code;
        reject(
          code === "ENOENT" || code === "ECONNREFUSED"
            ? new DaemonNotRunningError(this.socketPath, err)
            : err,
        );
      };
      const onConnect = (): void => {
        clearTimeout(timer);
        sock.off("error", onErr);
        // Errors from here on close the socket, and a closed socket fails what is waiting.
        sock.on("error", () => undefined);
        resolve(sock);
      };
      sock.once("error", onErr);
      sock.once("connect", onConnect);
    });
  }

  /**
   * Runs `check` on the open endpoint (nothing has been written to it), then reads the token;
   * only then is the connection used. On any failure the endpoint is closed unused.
   */
  private async finishConnecting(sock: Socket, check: () => Promise<void>): Promise<void> {
    try {
      await check();
      this.token = this.tokenOverride ?? (await this.readToken());
      if (sock.destroyed) {
        throw new Error(
          `AstraDaemon at ${this.socketPath} closed the connection while it was checked.`,
        );
      }
    } catch (error) {
      sock.destroy();
      throw error;
    }
    this.socket = sock;
    this.attachListeners(sock);
  }

  private attachListeners(sock: Socket): void {
    sock.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      let nl = this.buffer.indexOf("\n");
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        nl = this.buffer.indexOf("\n");
        if (!line) continue;
        this.handleLine(line);
      }
    });
    sock.on("close", () => {
      for (const [, entry] of this.pending) {
        entry.reject(new Error("Daemon IPC connection closed."));
      }
      this.pending.clear();
      if (this.socket === sock) this.socket = null;
    });
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof msg["event"] === "string") {
      const reqId = msg["requestId"];
      const baseEv: DaemonIpcEvent = { event: msg["event"], params: msg["params"] };
      const broadcastEv: DaemonIpcEvent =
        typeof reqId === "number" ? { ...baseEv, requestId: reqId } : baseEv;
      if (typeof reqId === "number") {
        this.pending.get(reqId)?.onEvent?.(baseEv);
      }
      for (const listener of this.eventListeners) {
        listener(broadcastEv);
      }
      return;
    }
    const id = msg["id"];
    if (typeof id !== "number") return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    const err = msg["error"] as { message?: string } | undefined;
    if (err) {
      entry.reject(new Error(err.message ?? "Daemon RPC error"));
      return;
    }
    entry.resolve(msg["result"]);
  }

  onEvent(listener: (ev: DaemonIpcEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    onEvent?: (ev: DaemonIpcEvent) => void,
  ): Promise<T> {
    await this.connect();
    const sock = this.socket;
    if (!sock || sock.destroyed) {
      throw new Error("Daemon IPC socket is not connected.");
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        onEvent,
      });
      sock.write(`${JSON.stringify({ id, token: this.token, method, params })}\n`);
    });
  }

  async close(): Promise<void> {
    const sock = this.socket;
    this.socket = null;
    if (sock && !sock.destroyed) {
      sock.destroy();
    }
    for (const entry of this.pending.values()) {
      entry.reject(new Error("Daemon IPC connection closed."));
    }
    this.pending.clear();
  }
}

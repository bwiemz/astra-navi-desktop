import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  constants as fsConstants,
  lstatSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { chmod, mkdir, readFile, rm, stat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { DaemonAuthUnlockController } from "../core/keyRecovery.ts";
import { openNoFollow } from "../core/noFollowOpen.ts";
import { dataDir } from "../core/paths.ts";
import {
  ensurePrivateRuntimeDir,
  privateRuntimeDirSync,
  tidyPrivateRuntimeDir,
  type PrivateRuntimeDir,
} from "../core/ramDir.ts";
import { zeroBuffer } from "../core/secrets.ts";
import {
  windowsSystemProgram,
  windowsSystemRoot as checkedWindowsSystemRoot,
} from "../core/windowsPrograms.ts";
import { queryWindowsPipeServerOwnerSid, type PipeOwnerSpawn } from "./windowsPipeOwner.ts";
import {
  BINARY_AUDIO_HEADER_BYTES,
  BINARY_AUDIO_MAGIC,
  BINARY_AUDIO_VERSION,
  BinaryAudioFrameDecoder,
  BinaryAudioFrameFlags,
  BinaryAudioFrameKind,
  BinaryAudioPlaneClientBase,
  BinaryAudioPlaneServerBase,
  deriveBinaryAudioToken,
  encodeBinaryAudioFrame,
  MAX_BINARY_AUDIO_FRAME_BYTES,
  resolveDaemonAudioSocketPathWith,
  type BinaryAudioPlaneClientOptions,
  type BinaryAudioPlaneServerOptions,
  type BinaryAudioSocketDeps,
} from "./ipcServer/binaryAudioPlane.ts";
import {
  constantTimeTokenMatch,
  DAEMON_IPC_PROTOCOL_VERSION,
  DaemonAlreadyActiveError,
  DaemonNotRunningError,
  DaemonVersionMismatchError,
  DEFAULT_MAX_CONCURRENT_CLIENT_REVERSE_RPC,
  DEFAULT_MAX_PENDING_REVERSE_RPC,
  DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES,
  DEFAULT_REVERSE_RPC_TIMEOUT_MS,
  evaluateDaemonHelloCompatibility,
  missingOnDisk,
  probeSocketActive,
  resolveDefaultDaemonBuildInfo,
  ReverseRpcBackpressureError,
  ReverseRpcTimeoutError,
  ReverseRpcUnavailableError,
  type DaemonHelloRequest,
  type DaemonHelloResponse,
  type DaemonIpcClientOptions,
  type DaemonIpcEvent,
  type DaemonIpcServerOptions,
  type DaemonRpcContext,
  type DaemonRpcHandler,
  type DaemonVersionMismatchReason,
  type ReverseRpcCallOptions,
  type ReverseRpcContext,
  type ReverseRpcHandler,
} from "./ipcServer/protocol.ts";

export {
  BINARY_AUDIO_HEADER_BYTES,
  BINARY_AUDIO_MAGIC,
  BINARY_AUDIO_VERSION,
  BinaryAudioFrameDecoder,
  BinaryAudioFrameFlags,
  BinaryAudioFrameKind,
  DEFAULT_MAX_BINARY_AUDIO_BUFFER_BYTES,
  DEFAULT_MAX_BINARY_AUDIO_QUEUE_BYTES,
  deriveBinaryAudioToken,
  encodeBinaryAudioFrame,
  MAX_BINARY_AUDIO_FRAME_BYTES,
  type BinaryAudioFrame,
  type BinaryAudioFrameKindValue,
  type BinaryAudioPlaneClientOptions,
  type BinaryAudioPlaneServerOptions,
} from "./ipcServer/binaryAudioPlane.ts";
export {
  DAEMON_IPC_PROTOCOL_VERSION,
  DaemonAlreadyActiveError,
  DaemonNotRunningError,
  DaemonVersionMismatchError,
  evaluateDaemonHelloCompatibility,
  resolveDefaultDaemonBuildInfo,
  ReverseRpcBackpressureError,
  ReverseRpcTimeoutError,
  ReverseRpcUnavailableError,
  type DaemonHelloRequest,
  type DaemonHelloResponse,
  type DaemonIpcClientOptions,
  type DaemonIpcEvent,
  type DaemonIpcServerOptions,
  type DaemonRpcContext,
  type DaemonRpcHandler,
  type DaemonVersionMismatchReason,
  type ReverseRpcCallOptions,
  type ReverseRpcContext,
  type ReverseRpcHandler,
};

/**
 * The SystemRoot the account behind her pipe is read under: a local drive path, never a
 * network or device name (see `windowsSystemRoot` in src/core/windowsPrograms.ts, where every
 * program of Windows' own is named from it). Kept here under this name for those who look for
 * it with the pipe (docs/CLAIMS.md CLM-76).
 */
export const windowsSystemRoot = checkedWindowsSystemRoot;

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
    /** Starts PowerShell; by default, for real, and one answers every check in this process. */
    spawnFn?: PipeOwnerSpawn;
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

interface ServerClientMeta {
  clientName: string;
  capabilities: Set<string>;
  droppedEvents: number;
  backpressureDrainScheduled: boolean;
}

interface PendingReverseRpcEntry {
  socket: Socket;
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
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
  private readonly protocolVersion: number;
  private readonly appVersion: string;
  private readonly buildHash: string;
  private readonly capabilities: string[];
  private authUnlockController: DaemonAuthUnlockController | null;
  private readonly maxPendingReverseRpc: number;
  private readonly defaultReverseRpcTimeoutMs: number;
  private readonly maxSubscriberQueueBytes: number;
  private readonly enableBinaryAudioPlane: boolean;
  private readonly configuredAudioSocketPath?: string;
  private binaryAudioPlane: BinaryAudioPlaneServer | null = null;
  private server: Server | null = null;
  private readonly clients = new Set<Socket>();
  private readonly eventSubscribers = new Set<Socket>();
  private readonly clientMeta = new Map<Socket, ServerClientMeta>();
  private readonly pendingReverseRpc = new Map<string, PendingReverseRpcEntry>();
  private reverseRpcSeq = 0;
  private totalDroppedEvents = 0;
  /** Aborts when the connection closes; see `DaemonRpcContext.signal`. */
  private readonly connectionSignals = new WeakMap<Socket, AbortSignal>();

  constructor(options: DaemonIpcServerOptions) {
    this.socketPath = normalizeIpcSocketPath(
      options.socketPath ?? resolveDaemonSocketPath(options.dataDir ?? dataDir()),
    );
    this.tokenDir = options.tokenFile ? null : daemonTokenRuntimeDir(options.dataDir);
    this.tokenFile = options.tokenFile ?? join(this.tokenDir?.path ?? "", DAEMON_TOKEN_NAME);
    this.token = options.token ?? randomBytes(32).toString("hex");
    this.principal = options.principal ?? resolveLocalIpcPrincipal();
    this.handlers = options.handlers;
    this.fallbackHandler = options.fallbackHandler;
    const defaults = resolveDefaultDaemonBuildInfo();
    this.protocolVersion = options.protocolVersion ?? defaults.protocolVersion;
    this.appVersion = options.appVersion ?? defaults.appVersion;
    this.buildHash = options.buildHash ?? defaults.buildHash;
    this.enableBinaryAudioPlane = options.enableBinaryAudioPlane === true;
    this.configuredAudioSocketPath = options.audioSocketPath;
    const baseCaps = [
      "control-ndjson",
      "reverse-rpc",
      "auth-unlock",
      ...(this.enableBinaryAudioPlane ? ["binary-audio-plane"] : []),
    ];
    this.capabilities = [
      ...new Set([...baseCaps, ...(options.capabilities ? [...options.capabilities] : [])]),
    ];
    this.authUnlockController = options.authUnlockController ?? null;
    this.maxPendingReverseRpc = Math.max(
      1,
      options.maxPendingReverseRpc ?? DEFAULT_MAX_PENDING_REVERSE_RPC,
    );
    this.defaultReverseRpcTimeoutMs = Math.max(
      50,
      options.defaultReverseRpcTimeoutMs ?? DEFAULT_REVERSE_RPC_TIMEOUT_MS,
    );
    this.maxSubscriberQueueBytes = Math.max(
      1024,
      options.maxSubscriberQueueBytes ?? DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES,
    );
  }

  getToken(): string {
    return this.token;
  }

  getPrincipal(): string {
    return this.principal;
  }

  getProtocolIdentity(): {
    protocolVersion: number;
    appVersion: string;
    buildHash: string;
    capabilities: string[];
  } {
    return {
      protocolVersion: this.protocolVersion,
      appVersion: this.appVersion,
      buildHash: this.buildHash,
      capabilities: [...this.capabilities],
    };
  }

  setAuthUnlockController(controller: DaemonAuthUnlockController | null): void {
    this.authUnlockController = controller;
  }

  getBinaryAudioPlane(): BinaryAudioPlaneServer | null {
    return this.binaryAudioPlane;
  }

  getBackpressureStats(): {
    droppedEvents: number;
    activeSubscribers: number;
    pendingReverseRpc: number;
  } {
    return {
      droppedEvents: this.totalDroppedEvents,
      activeSubscribers: this.eventSubscribers.size,
      pendingReverseRpc: this.pendingReverseRpc.size,
    };
  }

  hasReverseRpcClient(requiredCapability = "reverse-rpc"): boolean {
    return this.findReverseRpcTarget(requiredCapability) !== null;
  }

  private findReverseRpcTarget(requiredCapability: string): Socket | null {
    // Prefer the most recently connected capable client (typically the active Electron window).
    const ordered = [...this.clients].reverse();
    for (const sock of ordered) {
      if (sock.destroyed || !sock.writable) continue;
      const meta = this.clientMeta.get(sock);
      if (meta?.capabilities.has(requiredCapability)) {
        return sock;
      }
    }
    return null;
  }

  /**
   * Invokes a bidirectional reverse-RPC method on an attached capable client (e.g. Electron UI
   * permission prompt or browser read callback), enforcing requestId correlation, timeout,
   * cancellation, and bounded in-flight backpressure.
   */
  callClient<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    options: ReverseRpcCallOptions = {},
  ): Promise<T> {
    const capability = options.requiredCapability ?? "reverse-rpc";
    const target = options.targetSocket ?? this.findReverseRpcTarget(capability);
    if (!target || target.destroyed || !target.writable || !this.clients.has(target)) {
      return Promise.reject(new ReverseRpcUnavailableError(method));
    }
    if (this.pendingReverseRpc.size >= this.maxPendingReverseRpc) {
      return Promise.reject(
        new ReverseRpcBackpressureError(
          method,
          `in-flight reverse-RPC limit (${this.maxPendingReverseRpc}) reached`,
        ),
      );
    }
    if (target.writableLength > this.maxSubscriberQueueBytes) {
      return Promise.reject(
        new ReverseRpcBackpressureError(
          method,
          `client socket queue (${target.writableLength} B) exceeds ${this.maxSubscriberQueueBytes} B`,
        ),
      );
    }
    if (options.signal?.aborted) {
      return Promise.reject(new Error(`Reverse-RPC "${method}" aborted before dispatch.`));
    }

    const timeoutMs = Math.max(50, options.timeoutMs ?? this.defaultReverseRpcTimeoutMs);
    const requestId = `rev-${++this.reverseRpcSeq}`;
    const payloadLine = `${JSON.stringify({
      type: "reverse_rpc_request",
      requestId,
      method,
      params,
      timeoutMs,
    })}\n`;
    if (Buffer.byteLength(payloadLine, "utf8") > MAX_FRAME_BYTES) {
      return Promise.reject(new Error(`Reverse-RPC "${method}" frame exceeds 1 MiB limit.`));
    }

    return new Promise<T>((resolvePromise, rejectPromise) => {
      const cleanupEntry = (): PendingReverseRpcEntry | undefined => {
        const current = this.pendingReverseRpc.get(requestId);
        if (!current) return undefined;
        this.pendingReverseRpc.delete(requestId);
        clearTimeout(current.timer);
        current.cleanupAbort?.();
        return current;
      };

      const timer = setTimeout(() => {
        const entry = cleanupEntry();
        if (!entry) return;
        if (!target.destroyed && target.writable) {
          target.write(
            `${JSON.stringify({ event: "reverse_rpc:cancel", params: { requestId, reason: "timeout" } })}\n`,
          );
        }
        entry.reject(new ReverseRpcTimeoutError(method, requestId, timeoutMs));
      }, timeoutMs);

      let cleanupAbort: (() => void) | undefined;
      if (options.signal) {
        const onAbort = (): void => {
          const entry = cleanupEntry();
          if (!entry) return;
          if (!target.destroyed && target.writable) {
            target.write(
              `${JSON.stringify({ event: "reverse_rpc:cancel", params: { requestId, reason: "aborted" } })}\n`,
            );
          }
          entry.reject(new Error(`Reverse-RPC "${method}" (${requestId}) was aborted.`));
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        cleanupAbort = () => options.signal?.removeEventListener("abort", onAbort);
      }

      this.pendingReverseRpc.set(requestId, {
        socket: target,
        method,
        resolve: resolvePromise as (v: unknown) => void,
        reject: rejectPromise,
        timer,
        ...(cleanupAbort ? { cleanupAbort } : {}),
      });

      target.write(payloadLine);
    });
  }

  broadcastEvent(event: string, params: unknown): void {
    const line = `${JSON.stringify({ event, params })}\n`;
    for (const sock of this.eventSubscribers) {
      if (sock.destroyed || !sock.writable) continue;
      if (sock.writableLength > this.maxSubscriberQueueBytes) {
        this.totalDroppedEvents += 1;
        const meta = this.clientMeta.get(sock);
        if (meta) {
          meta.droppedEvents += 1;
          if (!meta.backpressureDrainScheduled) {
            meta.backpressureDrainScheduled = true;
            sock.once("drain", () => {
              meta.backpressureDrainScheduled = false;
              const dropped = meta.droppedEvents;
              meta.droppedEvents = 0;
              if (dropped > 0 && !sock.destroyed && sock.writable) {
                sock.write(
                  `${JSON.stringify({ event: "ipc:backpressure", params: { dropped } })}\n`,
                );
              }
            });
          }
        }
        continue;
      }
      sock.write(line);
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
      if (this.enableBinaryAudioPlane) {
        const audioSocketPath =
          this.configuredAudioSocketPath ?? resolveDaemonAudioSocketPath(this.socketPath);
        const audioPlane = new BinaryAudioPlaneServer({
          socketPath: audioSocketPath,
          token: this.token,
        });
        await audioPlane.start();
        this.binaryAudioPlane = audioPlane;
      }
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
    this.clientMeta.set(socket, {
      clientName: "unknown",
      capabilities: new Set<string>(),
      droppedEvents: 0,
      backpressureDrainScheduled: false,
    });
    let buffer = "";
    const decoder = new StringDecoder("utf8");
    // What this caller asked for is given up when it goes: see `DaemonRpcContext.signal`.
    const gone = new AbortController();
    this.connectionSignals.set(socket, gone.signal);

    const cleanup = (): void => {
      this.clients.delete(socket);
      this.eventSubscribers.delete(socket);
      this.clientMeta.delete(socket);
      for (const [reqId, entry] of this.pendingReverseRpc) {
        if (entry.socket !== socket) continue;
        this.pendingReverseRpc.delete(reqId);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        entry.reject(new Error(`Attached client disconnected during reverse-RPC "${entry.method}".`));
      }
      gone.abort(new Error("Cancelled: the caller went away."));
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);

    const drainLines = (): void => {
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
    };

    socket.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      drainLines();
    });
    socket.on("end", () => {
      const tail = decoder.end();
      if (tail) {
        buffer += tail;
        drainLines();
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

    // Bidirectional reverse-RPC response from an attached client.
    if (parsed["type"] === "reverse_rpc_response") {
      const requestId = typeof parsed["requestId"] === "string" ? parsed["requestId"] : "";
      const entry = requestId ? this.pendingReverseRpc.get(requestId) : undefined;
      if (!entry || entry.socket !== socket) return;
      this.pendingReverseRpc.delete(requestId);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      const errObj = parsed["error"] as { message?: unknown } | undefined;
      if (errObj && typeof errObj === "object") {
        entry.reject(
          new Error(
            typeof errObj.message === "string" && errObj.message.length > 0
              ? errObj.message
              : `Reverse-RPC "${entry.method}" failed on attached client.`,
          ),
        );
      } else {
        entry.resolve(parsed["result"]);
      }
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

    if (method === "daemon.hello") {
      const meta = this.clientMeta.get(socket);
      if (meta) {
        if (typeof params["clientName"] === "string" && params["clientName"].trim().length > 0) {
          meta.clientName = params["clientName"].trim();
        }
        if (Array.isArray(params["capabilities"])) {
          for (const cap of params["capabilities"]) {
            if (typeof cap === "string" && cap.trim().length > 0) {
              meta.capabilities.add(cap.trim());
            }
          }
        }
      }
      const clientReq: DaemonHelloRequest = {
        ...(typeof params["protocolVersion"] === "number"
          ? { protocolVersion: params["protocolVersion"] }
          : {}),
        ...(typeof params["appVersion"] === "string" ? { appVersion: params["appVersion"] } : {}),
        ...(typeof params["buildHash"] === "string" ? { buildHash: params["buildHash"] } : {}),
      };
      const mismatchReason = evaluateDaemonHelloCompatibility(clientReq, {
        protocolVersion: this.protocolVersion,
        appVersion: this.appVersion,
        buildHash: this.buildHash,
      });
      const baseHello: DaemonHelloResponse = {
        protocolVersion: this.protocolVersion,
        appVersion: this.appVersion,
        buildHash: this.buildHash,
        pid: process.pid,
        principal: this.principal,
        capabilities: [...this.capabilities],
        audioSocketPath: this.binaryAudioPlane?.socketPath ?? null,
        compatible: mismatchReason === null,
        ...(mismatchReason !== null ? { mismatchReason } : {}),
        ...(this.authUnlockController
          ? { unlockState: this.authUnlockController.getUnlockStatus() }
          : {}),
      };
      const customHelloHandler = this.handlers["daemon.hello"];
      if (customHelloHandler) {
        try {
          const extra = await customHelloHandler(params, this.buildRpcContext(socket, id));
          const merged =
            extra && typeof extra === "object" && !Array.isArray(extra)
              ? { ...baseHello, ...(extra as Record<string, unknown>) }
              : baseHello;
          if (!socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify({ id, result: merged })}\n`);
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
        return;
      }
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify({ id, result: baseHello })}\n`);
      }
      return;
    }

    if (method === "auth.unlockStatus" && !this.handlers[method] && this.authUnlockController) {
      try {
        const status = this.authUnlockController.getUnlockStatus();
        if (!socket.destroyed && socket.writable) {
          socket.write(`${JSON.stringify({ id, result: status })}\n`);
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
      return;
    }

    if (
      method === "auth.unlockWithPassphrase" &&
      !this.handlers[method] &&
      this.authUnlockController
    ) {
      const b64 = typeof params["passphraseBase64"] === "string" ? params["passphraseBase64"] : null;
      const plain = typeof params["passphrase"] === "string" ? params["passphrase"] : null;
      const initializeIfNew = params["initializeIfNew"] === true;
      // Scrub passphrase fields from the parsed params object immediately.
      Reflect.deleteProperty(params, "passphraseBase64");
      Reflect.deleteProperty(params, "passphrase");

      const passBuf =
        b64 !== null
          ? Buffer.from(b64, "base64")
          : plain !== null
            ? Buffer.from(plain, "utf8")
            : Buffer.alloc(0);
      try {
        const res = await this.authUnlockController.unlockWithPassphrase(passBuf, {
          initializeIfNew,
        });
        if (res.ok && res.status.unlocked) {
          this.broadcastEvent("auth:unlocked", { status: res.status });
        }
        if (!socket.destroyed && socket.writable) {
          socket.write(`${JSON.stringify({ id, result: res })}\n`);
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
      } finally {
        zeroBuffer(passBuf);
      }
      return;
    }

    const handler = this.handlers[method] ?? this.fallbackHandler?.(method);
    if (!handler) {
      socket.write(
        `${JSON.stringify({ id, error: { code: -32601, message: `Method not found: ${method}` } })}\n`,
      );
      return;
    }

    const ctx = this.buildRpcContext(socket, id);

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

  private buildRpcContext(socket: Socket, id: string | number | null): DaemonRpcContext {
    return {
      emitEvent: (event: string, evParams: unknown) => {
        if (!socket.destroyed && socket.writable) {
          socket.write(`${JSON.stringify({ event, requestId: id, params: evParams })}\n`);
        }
      },
      principal: this.principal,
      ...(this.connectionSignals.has(socket)
        ? { signal: this.connectionSignals.get(socket) as AbortSignal }
        : {}),
      callClient: <T = unknown>(
        method: string,
        params: Record<string, unknown> = {},
        options: ReverseRpcCallOptions = {},
      ): Promise<T> => {
        const cap = options.requiredCapability ?? "reverse-rpc";
        const preferCaller =
          options.targetSocket === undefined && this.clientMeta.get(socket)?.capabilities.has(cap);
        return this.callClient<T>(method, params, {
          ...options,
          ...(preferCaller ? { targetSocket: socket } : {}),
        });
      },
    };
  }

  async stop(): Promise<void> {
    if (this.binaryAudioPlane) {
      const plane = this.binaryAudioPlane;
      this.binaryAudioPlane = null;
      await plane.stop().catch(() => undefined);
    }

    for (const [reqId, entry] of this.pendingReverseRpc) {
      this.pendingReverseRpc.delete(reqId);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(new Error("Daemon IPC server stopped during reverse-RPC."));
    }

    for (const sock of this.clients) {
      sock.destroy();
    }
    this.clients.clear();
    this.eventSubscribers.clear();
    this.clientMeta.clear();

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

export class DaemonIpcClient {
  private readonly socketPath: string;
  /** Where the token may be: the one place the caller named, or every place a daemon writes it. */
  private readonly tokenFiles: string[];
  private tokenOverride?: string;
  private readonly timeoutMs: number;
  private readonly expectedWinSid?: string;
  private readonly verifyWindowsPipeOwnerFn?: (pipePath: string, expectedSid: string) => Promise<void>;
  private readonly maxConcurrentReverseRpc: number;
  private socket: Socket | null = null;
  /** The connection under way, which calls made meanwhile wait for. */
  private connecting: Promise<void> | null = null;
  /** Settles once the last call's frame is written, or it failed: the next call writes after. */
  private lastWrite: Promise<void> = Promise.resolve();
  /**
   * True while `onReconnect` listeners run on a new connection. What they send sets it up (the
   * PC's lock state, say), so it is written at once, ahead of the calls that waited for it.
   */
  private settingUp = false;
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
  private readonly reconnectListeners = new Set<() => void>();
  private readonly disconnectListeners = new Set<() => void>();
  /** Set by the first connection: each one after it replaces a connection that dropped. */
  private hasConnected = false;
  private readonly reverseHandlers = new Map<string, ReverseRpcHandler>();
  private reverseFallbackHandler: ((method: string) => ReverseRpcHandler | undefined) | null = null;
  private readonly activeReverseRpc = new Map<string, AbortController>();

  constructor(options: DaemonIpcClientOptions = {}) {
    this.socketPath = normalizeIpcSocketPath(
      // Her daemon always names the folder it works on, the usual one too, and listens where that
      // says; without the name here, `resolveDaemonSocketPath` gives another place.
      options.socketPath ?? resolveDaemonSocketPath(options.dataDir ?? dataDir()),
    );
    this.tokenFiles = options.tokenFile
      ? [options.tokenFile]
      : daemonTokenFileCandidates(options.dataDir);
    this.tokenOverride = options.token;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.expectedWinSid = options.expectedWinSid;
    this.verifyWindowsPipeOwnerFn = options.verifyWindowsPipeOwner;
    this.maxConcurrentReverseRpc = Math.max(
      1,
      options.maxConcurrentReverseRpc ?? DEFAULT_MAX_CONCURRENT_CLIENT_REVERSE_RPC,
    );
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  getToken(): string {
    return this.token;
  }

  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  /** Registers a handler for daemon -> client reverse-RPC invocations. */
  registerReverseHandler(method: string, handler: ReverseRpcHandler): () => void {
    this.reverseHandlers.set(method, handler);
    return () => {
      if (this.reverseHandlers.get(method) === handler) {
        this.reverseHandlers.delete(method);
      }
    };
  }

  setReverseFallbackHandler(
    handler: ((method: string) => ReverseRpcHandler | undefined) | null,
  ): void {
    this.reverseFallbackHandler = handler;
  }

  hasReverseHandlers(): boolean {
    return this.reverseHandlers.size > 0 || this.reverseFallbackHandler !== null;
  }

  hello(request: DaemonHelloRequest = {}): Promise<DaemonHelloResponse> {
    const payload: Record<string, unknown> = {};
    if (request.clientName !== undefined) payload["clientName"] = request.clientName;
    if (request.protocolVersion !== undefined) payload["protocolVersion"] = request.protocolVersion;
    if (request.appVersion !== undefined) payload["appVersion"] = request.appVersion;
    if (request.buildHash !== undefined) payload["buildHash"] = request.buildHash;
    if (request.capabilities !== undefined) payload["capabilities"] = [...request.capabilities];
    return this.call<DaemonHelloResponse>("daemon.hello", payload);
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
    const replaced = this.hasConnected;
    this.hasConnected = true;
    if (!replaced) return;
    this.settingUp = true;
    try {
      for (const listener of this.reconnectListeners) {
        try {
          listener();
        } catch {
          // One listener's failure does not keep the others from setting their part up again.
        }
      }
    } finally {
      this.settingUp = false;
    }
  }

  private attachListeners(sock: Socket): void {
    const decoder = new StringDecoder("utf8");
    const drainLines = (): void => {
      let nl = this.buffer.indexOf("\n");
      while (nl !== -1) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        nl = this.buffer.indexOf("\n");
        if (!line) continue;
        this.handleLine(line);
      }
    };
    sock.on("data", (chunk: Buffer) => {
      this.buffer += decoder.write(chunk);
      drainLines();
    });
    sock.on("end", () => {
      const tail = decoder.end();
      if (tail) {
        this.buffer += tail;
        drainLines();
      }
    });
    sock.on("close", () => {
      if (this.socket === sock) this.buffer = "";
      for (const [, entry] of this.pending) {
        entry.reject(new Error("Daemon IPC connection closed."));
      }
      this.pending.clear();
      for (const [, ac] of this.activeReverseRpc) {
        ac.abort(new Error("Daemon IPC connection closed."));
      }
      this.activeReverseRpc.clear();
      // Not ours any more: closed by close(), or already replaced. Nothing dropped.
      if (this.socket !== sock) return;
      this.socket = null;
      for (const listener of this.disconnectListeners) {
        try {
          listener();
        } catch {
          // One listener's failure does not keep the others from hearing it.
        }
      }
    });
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg["type"] === "reverse_rpc_request") {
      void this.handleReverseRpcRequest(msg);
      return;
    }
    if (typeof msg["event"] === "string") {
      if (msg["event"] === "reverse_rpc:cancel") {
        const cancelParams = msg["params"] as { requestId?: unknown } | undefined;
        if (typeof cancelParams?.requestId === "string") {
          this.activeReverseRpc
            .get(cancelParams.requestId)
            ?.abort(new Error("Reverse-RPC cancelled by daemon."));
        }
      }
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

  private sendReverseRpcReply(
    requestId: string,
    payload: { result?: unknown; error?: { code: number; message: string } },
  ): void {
    const sock = this.socket;
    if (!sock || sock.destroyed || !sock.writable) return;
    const line = `${JSON.stringify({
      type: "reverse_rpc_response",
      requestId,
      token: this.token,
      ...payload,
    })}\n`;
    if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) {
      sock.write(
        `${JSON.stringify({
          type: "reverse_rpc_response",
          requestId,
          token: this.token,
          error: { code: -32000, message: "Reverse-RPC response exceeds 1 MiB control plane limit" },
        })}\n`,
      );
      return;
    }
    sock.write(line);
  }

  private async handleReverseRpcRequest(msg: Record<string, unknown>): Promise<void> {
    const requestId = typeof msg["requestId"] === "string" ? msg["requestId"] : "";
    const method = typeof msg["method"] === "string" ? msg["method"] : "";
    if (!requestId || !method) return;

    if (this.activeReverseRpc.size >= this.maxConcurrentReverseRpc) {
      this.sendReverseRpcReply(requestId, {
        error: {
          code: -32008,
          message: `Client reverse-RPC backpressure limit (${this.maxConcurrentReverseRpc}) exceeded.`,
        },
      });
      return;
    }

    const handler = this.reverseHandlers.get(method) ?? this.reverseFallbackHandler?.(method);
    if (!handler) {
      this.sendReverseRpcReply(requestId, {
        error: { code: -32601, message: `Reverse-RPC method not found: ${method}` },
      });
      return;
    }

    const params =
      typeof msg["params"] === "object" && msg["params"] !== null && !Array.isArray(msg["params"])
        ? (msg["params"] as Record<string, unknown>)
        : {};
    const ac = new AbortController();
    this.activeReverseRpc.set(requestId, ac);
    try {
      const result = await handler(params, { requestId, signal: ac.signal });
      if (!ac.signal.aborted) {
        this.sendReverseRpcReply(requestId, { result: result ?? null });
      }
    } catch (error) {
      if (!ac.signal.aborted) {
        this.sendReverseRpcReply(requestId, {
          error: {
            code: -32000,
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    } finally {
      this.activeReverseRpc.delete(requestId);
    }
  }

  onEvent(listener: (ev: DaemonIpcEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  /**
   * Runs `listener` each time a new connection replaces one that dropped (a call opens it by
   * itself), once it is up and before the calls that waited for it carry on. The daemon keeps what a
   * connection set up, such as its event subscription and the capabilities its `daemon.hello`
   * named, with that connection alone, so whoever set those up does so again here.
   */
  onReconnect(listener: () => void): () => void {
    this.reconnectListeners.add(listener);
    return () => this.reconnectListeners.delete(listener);
  }

  /**
   * Runs `listener` each time the open connection drops: the daemon stopped or restarted, or the
   * link broke. Not when this client closes it (`close()`). Nothing reconnects by itself; the next
   * call does (see `onReconnect`), so whoever must reach the daemon soon calls.
   */
  onDisconnect(listener: () => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  /**
   * Sends a request and waits for its answer. Frames are written in the order the calls were
   * made: each waits for the frame of the call before it. Waiting for the connection alone would
   * not keep that order: a call made while connecting resumes a few steps after the connection
   * is up, and a call made in those steps finds it up at once and would be written first. The one
   * exception is what an `onReconnect` listener sends while it runs, which goes ahead of them all.
   */
  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    onEvent?: (ev: DaemonIpcEvent) => void,
  ): Promise<T> {
    // A reconnect listener setting the new connection up: written now, before the calls that
    // waited for this connection carry on (see `onReconnect`). A daemon that restarted would
    // otherwise run the first of them before it heard, say, that the PC is locked.
    if (this.settingUp) return this.writeRequest<T>(method, params, onEvent);
    // Asked for now, so calls made while a connection is under way share it.
    const turn = Promise.all([this.connect(), this.lastWrite]);
    // The answer is wrapped, so the next call waits for this frame only, never for its answer.
    const written = turn.then(() => ({ answer: this.writeRequest<T>(method, params, onEvent) }));
    this.lastWrite = written.then(
      () => undefined,
      () => undefined,
    );
    const { answer } = await written;
    return answer;
  }

  private writeRequest<T>(
    method: string,
    params: Record<string, unknown>,
    onEvent: ((ev: DaemonIpcEvent) => void) | undefined,
  ): Promise<T> {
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
    for (const ac of this.activeReverseRpc.values()) {
      ac.abort(new Error("Daemon IPC connection closed."));
    }
    this.activeReverseRpc.clear();
  }
}

/**
 * Derives the local UDS / Windows Named Pipe endpoint for the dedicated `BinaryAudioPlane`
 * from the daemon's control-plane socket/pipe path.
 */
export function resolveDaemonAudioSocketPath(
  controlSocketPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return resolveDaemonAudioSocketPathWith(controlSocketPath, platform, normalizeIpcSocketPath);
}

const BINARY_AUDIO_SOCKET_DEPS: BinaryAudioSocketDeps = {
  normalizeIpcSocketPath,
  assertSafePosixSocketParent,
  assertSafePosixSocket,
  resolveCurrentWindowsUserSid,
  verifyWindowsPipeServerOwner,
};

/**
 * Authenticated local binary stream server (`BinaryAudioPlaneServer`) carrying raw
 * length-prefixed STT/TTS PCM frames outside the 1 MiB NDJSON control plane.
 */
export class BinaryAudioPlaneServer extends BinaryAudioPlaneServerBase {
  constructor(options: BinaryAudioPlaneServerOptions) {
    super(options, BINARY_AUDIO_SOCKET_DEPS);
  }
}

/**
 * Authenticated local binary audio client (`BinaryAudioPlaneClient`) paired with
 * `BinaryAudioPlaneServer`.
 */
export class BinaryAudioPlaneClient extends BinaryAudioPlaneClientBase {
  constructor(options: BinaryAudioPlaneClientOptions) {
    super(options, BINARY_AUDIO_SOCKET_DEPS);
  }
}

/** Convenience facade for Astra Navi's dedicated local length-prefixed binary audio stream plane. */
export const BinaryAudioPlane = {
  MAGIC: BINARY_AUDIO_MAGIC,
  VERSION: BINARY_AUDIO_VERSION,
  HEADER_BYTES: BINARY_AUDIO_HEADER_BYTES,
  MAX_FRAME_BYTES: MAX_BINARY_AUDIO_FRAME_BYTES,
  FrameKind: BinaryAudioFrameKind,
  FrameFlags: BinaryAudioFrameFlags,
  encodeFrame: encodeBinaryAudioFrame,
  Decoder: BinaryAudioFrameDecoder,
  Server: BinaryAudioPlaneServer,
  Client: BinaryAudioPlaneClient,
  resolveSocketPath: resolveDaemonAudioSocketPath,
  deriveToken: deriveBinaryAudioToken,
} as const;

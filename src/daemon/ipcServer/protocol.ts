import { timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { resolve } from "node:path";
import type {
  DaemonAuthUnlockController,
  DaemonUnlockStatus,
} from "../../core/keyRecovery.ts";

export const DAEMON_IPC_PROTOCOL_VERSION = 2;

export const DEFAULT_MAX_PENDING_REVERSE_RPC = 64;
export const DEFAULT_REVERSE_RPC_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_SUBSCRIBER_QUEUE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_CLIENT_REVERSE_RPC = 32;

let cachedPackageVersion: string | null = null;

/** Reads the package version once (cached) for `daemon.hello` upgrade detection. */
export function resolveDefaultDaemonBuildInfo(): {
  protocolVersion: number;
  appVersion: string;
  buildHash: string;
} {
  if (cachedPackageVersion === null) {
    try {
      const pkgPath = resolve(import.meta.dirname, "..", "..", "..", "package.json");
      const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: unknown };
      cachedPackageVersion =
        typeof parsed.version === "string" && parsed.version.trim().length > 0
          ? parsed.version.trim()
          : "0.0.0-dev";
    } catch {
      cachedPackageVersion = "0.0.0-dev";
    }
  }
  const buildHash = process.env["ASTRA_NAVI_BUILD_HASH"]?.trim() || "dev";
  return {
    protocolVersion: DAEMON_IPC_PROTOCOL_VERSION,
    appVersion: cachedPackageVersion,
    buildHash,
  };
}

export interface DaemonHelloRequest {
  clientName?: string;
  protocolVersion?: number;
  appVersion?: string;
  buildHash?: string;
  capabilities?: readonly string[];
}

export type DaemonVersionMismatchReason = "protocol_version" | "app_version" | "build_hash";

export interface DaemonHelloResponse {
  protocolVersion: number;
  appVersion: string;
  buildHash: string;
  pid: number;
  principal: string;
  capabilities: string[];
  audioSocketPath: string | null;
  compatible: boolean;
  mismatchReason?: DaemonVersionMismatchReason;
  unlockState?: DaemonUnlockStatus;
}

export class DaemonVersionMismatchError extends Error {
  readonly code = "DAEMON_VERSION_MISMATCH" as const;
  readonly reason: DaemonVersionMismatchReason;
  readonly client: { protocolVersion: number; appVersion?: string; buildHash?: string };
  readonly server: DaemonHelloResponse;

  constructor(
    reason: DaemonVersionMismatchReason,
    client: { protocolVersion: number; appVersion?: string; buildHash?: string },
    server: DaemonHelloResponse,
  ) {
    super(
      `AstraDaemon handshake mismatch (${reason}): client=${client.appVersion ?? "unknown"}#${client.buildHash ?? "unknown"} (proto v${client.protocolVersion}), daemon=${server.appVersion}#${server.buildHash} (proto v${server.protocolVersion}).`,
    );
    this.name = "DaemonVersionMismatchError";
    this.reason = reason;
    this.client = client;
    this.server = server;
  }
}

export function evaluateDaemonHelloCompatibility(
  client: { protocolVersion?: number; appVersion?: string; buildHash?: string },
  server: { protocolVersion: number; appVersion: string; buildHash: string },
): DaemonVersionMismatchReason | null {
  if (
    typeof client.protocolVersion === "number" &&
    client.protocolVersion !== server.protocolVersion
  ) {
    return "protocol_version";
  }
  if (
    typeof client.appVersion === "string" &&
    client.appVersion.length > 0 &&
    server.appVersion.length > 0 &&
    client.appVersion !== server.appVersion
  ) {
    return "app_version";
  }
  if (
    typeof client.buildHash === "string" &&
    client.buildHash.length > 0 &&
    server.buildHash.length > 0 &&
    client.buildHash !== server.buildHash
  ) {
    return "build_hash";
  }
  return null;
}

export class ReverseRpcTimeoutError extends Error {
  readonly code = "REVERSE_RPC_TIMEOUT" as const;
  readonly method: string;
  readonly requestId: string;
  readonly timeoutMs: number;

  constructor(method: string, requestId: string, timeoutMs: number) {
    super(`Reverse-RPC "${method}" (${requestId}) timed out after ${timeoutMs}ms.`);
    this.name = "ReverseRpcTimeoutError";
    this.method = method;
    this.requestId = requestId;
    this.timeoutMs = timeoutMs;
  }
}

export class ReverseRpcBackpressureError extends Error {
  readonly code = "REVERSE_RPC_BACKPRESSURE" as const;
  readonly method: string;

  constructor(method: string, detail: string) {
    super(`Reverse-RPC "${method}" rejected due to backpressure: ${detail}`);
    this.name = "ReverseRpcBackpressureError";
    this.method = method;
  }
}

export class ReverseRpcUnavailableError extends Error {
  readonly code = "REVERSE_RPC_UNAVAILABLE" as const;
  readonly method: string;

  constructor(method: string) {
    super(`No attached client with reverse-RPC support is available for "${method}".`);
    this.name = "ReverseRpcUnavailableError";
    this.method = method;
  }
}

export interface ReverseRpcContext {
  requestId: string;
  signal: AbortSignal;
}

export type ReverseRpcHandler = (
  params: Record<string, unknown>,
  ctx: ReverseRpcContext,
) => Promise<unknown> | unknown;

export interface ReverseRpcCallOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  targetSocket?: Socket;
  requiredCapability?: string;
}

export type DaemonRpcContext = {
  emitEvent: (event: string, params: unknown) => void;
  principal?: string;
  /**
   * Aborts when the caller's connection closes (the CLI was stopped with Ctrl-C, or the app
   * went away): nobody is waiting for the answer any more. Absent for in-process calls.
   */
  signal?: AbortSignal;
  /** Invokes a reverse-RPC callback on an attached client (defaulting to the calling client if capable). */
  callClient?: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: ReverseRpcCallOptions,
  ) => Promise<T>;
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
  /** Protocol/build metadata advertised via `daemon.hello`. */
  protocolVersion?: number;
  appVersion?: string;
  buildHash?: string;
  capabilities?: readonly string[];
  /** Optional `T-5a` unlock controller powering `auth.unlockStatus` / `auth.unlockWithPassphrase`. */
  authUnlockController?: DaemonAuthUnlockController;
  /** Maximum concurrent in-flight reverse-RPC calls before failing fast with backpressure. */
  maxPendingReverseRpc?: number;
  /** Default timeout in ms for server -> client reverse-RPC calls. */
  defaultReverseRpcTimeoutMs?: number;
  /** Maximum buffered outbound bytes per event subscriber before dropping telemetry frames. */
  maxSubscriberQueueBytes?: number;
  /** When true, starts the dedicated authenticated local `BinaryAudioPlaneServer` alongside the control plane. */
  enableBinaryAudioPlane?: boolean;
  /** Optional explicit socket/pipe path for `BinaryAudioPlaneServer`. */
  audioSocketPath?: string;
}

export function constantTimeTokenMatch(expectedHex: string, provided: unknown): boolean {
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
export function missingOnDisk(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR";
  }
}

export async function probeSocketActive(socketPath: string): Promise<boolean> {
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

export interface DaemonIpcClientOptions {
  socketPath?: string;
  dataDir?: string;
  tokenFile?: string;
  token?: string;
  timeoutMs?: number;
  expectedWinSid?: string;
  verifyWindowsPipeOwner?: (pipePath: string, expectedSid: string) => Promise<void>;
  /** Max simultaneous reverse-RPC invocations handled by this client before backpressure rejection. */
  maxConcurrentReverseRpc?: number;
}

export interface DaemonIpcEvent {
  event: string;
  params: unknown;
  requestId?: number;
}

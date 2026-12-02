import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { dataDir } from "../core/paths.ts";

const MAX_FRAME_BYTES = 1024 * 1024; // 1 MiB NDJSON line cap
const WINDOWS_PIPE_RE = /^(?:\\\\\.\\pipe\\|\/\/\.\/pipe\/)/i;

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

export function resolveDaemonSocketPath(customDataDir?: string): string {
  const override = process.env["ASTRA_NAVI_DAEMON_SOCKET"];
  if (override && override.trim().length > 0) return normalizeIpcSocketPath(override.trim());

  const resolvedDataDir = customDataDir ?? dataDir();
  const hasCustomDir =
    Boolean(customDataDir) ||
    Boolean(process.env["ASTRA_NAVI_DATA_DIR"]) ||
    Boolean(process.env["AI_CHAN_DATA_DIR"]);
  if (process.platform === "win32") {
    if (!hasCustomDir) return "\\\\.\\pipe\\astranavi-daemon";
    const suffix = createHash("sha256").update(resolvedDataDir).digest("hex").slice(0, 12);
    return `\\\\.\\pipe\\astranavi-daemon-${suffix}`;
  }

  if (hasCustomDir) {
    return normalizeIpcSocketPath(join(resolvedDataDir, "daemon.sock"));
  }

  const maxBytes = process.platform === "darwin" ? 96 : 100;
  const runtimeDir = process.env["XDG_RUNTIME_DIR"];
  if (runtimeDir && runtimeDir.trim().length > 0) {
    const candidate = join(runtimeDir.trim(), "astranavi", "daemon.sock");
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) return candidate;
  }

  const dataCandidate = join(resolvedDataDir, "daemon.sock");
  if (Buffer.byteLength(dataCandidate, "utf8") <= maxBytes) return dataCandidate;

  const homeCandidate = join(homedir(), ".astranavi", "daemon.sock");
  return normalizeIpcSocketPath(homeCandidate);
}

export function resolveDaemonTokenFile(customDataDir?: string): string {
  return join(customDataDir ?? dataDir(), "daemon.token");
}

export type DaemonRpcContext = {
  emitEvent: (event: string, params: unknown) => void;
};

export type DaemonRpcHandler = (
  params: Record<string, unknown>,
  ctx: DaemonRpcContext,
) => Promise<unknown> | unknown;

export interface DaemonIpcServerOptions {
  socketPath?: string;
  tokenFile?: string;
  token?: string;
  handlers: Record<string, DaemonRpcHandler>;
  fallbackHandler?: (method: string) => DaemonRpcHandler | undefined;
}

function constantTimeTokenMatch(expectedHex: string, provided: unknown): boolean {
  if (typeof provided !== "string" || provided.length === 0) return false;
  const a = Buffer.from(expectedHex, "utf8");
  const b = Buffer.from(provided, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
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
  private readonly token: string;
  private readonly handlers: Record<string, DaemonRpcHandler>;
  private readonly fallbackHandler?: (method: string) => DaemonRpcHandler | undefined;
  private server: Server | null = null;
  private readonly clients = new Set<Socket>();
  private readonly eventSubscribers = new Set<Socket>();

  constructor(options: DaemonIpcServerOptions) {
    this.socketPath = normalizeIpcSocketPath(options.socketPath ?? resolveDaemonSocketPath());
    this.tokenFile = options.tokenFile ?? resolveDaemonTokenFile();
    this.token = options.token ?? randomBytes(32).toString("hex");
    this.handlers = options.handlers;
    this.fallbackHandler = options.fallbackHandler;
  }

  getToken(): string {
    return this.token;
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
      await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 });
      if (existsSync(this.socketPath)) {
        const alive = await probeSocketActive(this.socketPath);
        if (alive) {
          throw new Error(`AstraDaemon IPC socket already active at ${this.socketPath}`);
        }
        await unlink(this.socketPath).catch(() => undefined);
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
      await chmod(this.socketPath, 0o600).catch(() => undefined);
    }

    await mkdir(dirname(this.tokenFile), { recursive: true, mode: 0o700 });
    await writeFile(this.tokenFile, `${this.token}\n`, { encoding: "utf8", mode: 0o600 });
    await chmod(this.tokenFile, 0o600).catch(() => undefined);
  }

  private handleConnection(socket: Socket): void {
    this.clients.add(socket);
    let buffer = "";

    const cleanup = (): void => {
      this.clients.delete(socket);
      this.eventSubscribers.delete(socket);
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
  }
}

export interface DaemonIpcClientOptions {
  socketPath?: string;
  tokenFile?: string;
  token?: string;
  timeoutMs?: number;
}

export class DaemonIpcClient {
  private readonly socketPath: string;
  private readonly tokenFile: string;
  private tokenOverride?: string;
  private readonly timeoutMs: number;
  private socket: Socket | null = null;
  private token = "";
  private nextId = 1;
  private buffer = "";
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      onEvent?: (ev: { event: string; params: unknown }) => void;
    }
  >();
  private readonly eventListeners = new Set<(ev: { event: string; params: unknown }) => void>();

  constructor(options: DaemonIpcClientOptions = {}) {
    this.socketPath = normalizeIpcSocketPath(options.socketPath ?? resolveDaemonSocketPath());
    this.tokenFile = options.tokenFile ?? resolveDaemonTokenFile();
    this.tokenOverride = options.token;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    this.token =
      this.tokenOverride ?? (await readFile(this.tokenFile, "utf8")).trim();

    await new Promise<void>((resolve, reject) => {
      const sock = createConnection(this.socketPath);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Timed out connecting to AstraDaemon at ${this.socketPath}`));
      }, this.timeoutMs);

      const onErr = (err: Error): void => {
        clearTimeout(timer);
        sock.off("connect", onConnect);
        reject(err);
      };
      const onConnect = (): void => {
        clearTimeout(timer);
        sock.off("error", onErr);
        this.socket = sock;
        this.attachListeners(sock);
        resolve();
      };
      sock.once("error", onErr);
      sock.once("connect", onConnect);
    });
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
      const ev = { event: msg["event"], params: msg["params"] };
      const reqId = msg["requestId"];
      if (typeof reqId === "number") {
        this.pending.get(reqId)?.onEvent?.(ev);
      }
      for (const listener of this.eventListeners) {
        listener(ev);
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

  onEvent(listener: (ev: { event: string; params: unknown }) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  async call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    onEvent?: (ev: { event: string; params: unknown }) => void,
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

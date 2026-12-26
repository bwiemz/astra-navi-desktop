import { spawn, type ChildProcess } from "node:child_process";
import { endsWithTheApp } from "../helperLifeline.ts";
import { MCP_ELICITATION_METHOD } from "../mcpElicitation.ts";
import {
  DEFAULT_TIMEOUT_MS,
  MAX_STDIO_BUFFER_BYTES,
  mcpRequestCancelledError,
} from "./constants.ts";
import { isDeprecatedSamplingMethod, validateMcpStdioLauncher } from "./launcherAndOAuth.ts";
import {
  assertSafeEnvOverrides,
  hasUnsafeCommandChars,
  resolveStdioCommand,
} from "./sanitization.ts";
import type { McpServerConfig } from "./schemasAndPolicy.ts";
import type {
  McpRequestOptions,
  McpServerNotification,
  McpServerRequest,
  McpTransport,
  PendingRpc,
  RejectedServerRequest,
} from "./types.ts";

/** Newline-delimited JSON-RPC 2.0 MCP transport over child process stdio. */
export class StdioMcpTransportImpl implements McpTransport {
  private readonly cfg: McpServerConfig;
  private child: ChildProcess | null = null;
  private terminatingChildren = new Set<Promise<void>>();
  private nextId = 1;
  private stdoutBuf = "";
  private readonly pending = new Map<number, PendingRpc>();
  private closedByCaller = false;
  private disconnectListener: ((reason: string) => void) | null = null;
  private rejectedRequestListener: ((event: RejectedServerRequest) => void) | null = null;
  private notificationListener: ((notification: McpServerNotification) => void) | null = null;
  private serverRequestHandler: ((request: McpServerRequest) => Promise<unknown>) | null = null;

  constructor(cfg: McpServerConfig) {
    this.cfg = cfg;
  }

  isConnected(): boolean {
    return this.child !== null && this.child.exitCode === null && this.child.signalCode === null;
  }

  onDisconnect(listener: (reason: string) => void): void {
    this.disconnectListener = listener;
  }

  onRejectedServerRequest(listener: (event: RejectedServerRequest) => void): void {
    this.rejectedRequestListener = listener;
  }

  onNotification(listener: (notification: McpServerNotification) => void): void {
    this.notificationListener = listener;
  }

  onServerRequest(handler: ((request: McpServerRequest) => Promise<unknown>) | null): void {
    this.serverRequestHandler = handler;
  }

  async connect(): Promise<void> {
    if (this.isConnected()) return;
    const rawCommand = this.cfg.command ?? "";
    if (!rawCommand || hasUnsafeCommandChars(rawCommand)) {
      throw new Error(`Unsafe or missing MCP stdio command "${rawCommand}".`);
    }
    const launcher = validateMcpStdioLauncher(rawCommand, this.cfg.args ?? [], {
      allowUnsafeLauncher: this.cfg.allowUnsafeLauncher,
    });
    if (!launcher.ok) {
      throw new Error(launcher.violations[0]?.message ?? "Blocked unsafe MCP stdio launcher.");
    }
    const resolved = resolveStdioCommand(rawCommand, this.cfg.args ?? []);
    const cleanEnv = assertSafeEnvOverrides(this.cfg.env);
    const spawnEnv: Record<string, string> = {
      ...cleanEnv,
      ...(resolved.useElectronAsNode
        ? { ELECTRON_RUN_AS_NODE: "1", npm_node_execpath: resolved.command }
        : {}),
    };
    if (resolved.prependPathDir) {
      const existingPath = spawnEnv["PATH"] ?? "";
      spawnEnv["PATH"] = existingPath
        ? `${resolved.prependPathDir};${existingPath}`
        : resolved.prependPathDir;
    }
    this.closedByCaller = false;
    this.stdoutBuf = "";
    let stderrTail = "";
    // Most of these end with their input, but not one that keeps a port or a timer of its own.
    const child = endsWithTheApp(
      spawn(resolved.command, resolved.args, {
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
        ...(this.cfg.cwd ? { cwd: this.cfg.cwd } : {}),
        env: spawnEnv,
        windowsHide: true,
      }),
    );
    this.child = child;
    child.stdin?.on("error", (err: Error) => {
      this.handleBrokenStdin(child, `MCP stdio stdin error: ${err.message}`);
    });
    child.stdin?.on("close", () => {
      if (this.child !== child || this.closedByCaller) return;
      if (child.exitCode !== null || child.signalCode !== null) return;
      this.handleBrokenStdin(child, "MCP stdio stdin closed unexpectedly");
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.handleChunk(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2048);
    });
    child.on("error", (err) => {
      const reason = `MCP stdio error: ${err.message}`;
      const wasActive = this.child === child;
      if (wasActive) {
        this.child = null;
        this.rejectAll(new Error(reason));
        if (!this.closedByCaller) {
          this.disconnectListener?.(reason);
        }
      }
    });
    child.on("exit", (code, signal) => {
      const reason = `MCP stdio process exited (${code ?? signal ?? "unknown"})${stderrTail ? `: ${stderrTail.trim()}` : ""}`;
      const wasActive = this.child === child;
      if (wasActive) {
        this.child = null;
        this.rejectAll(new Error(reason));
        if (!this.closedByCaller) {
          this.disconnectListener?.(reason);
        }
      }
    });
  }

  private handleBrokenStdin(child: ChildProcess, reason: string): void {
    if (this.child !== child) return;
    this.child = null;
    this.rejectAll(new Error(reason));
    this.trackTermination(this.terminateChild(child));
    if (!this.closedByCaller) {
      this.disconnectListener?.(reason);
    }
  }

  private rejectAll(err: Error): void {
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this.pending.delete(id);
    }
  }

  /**
   * Asks the server program to stop, forces it after a grace period, and resolves once it has
   * ended (or, should even that not end it, a little after the force). Nothing is left
   * running, nor holding files open, after the caller has been told it is closed.
   */
  private trackTermination(promise: Promise<void>): Promise<void> {
    this.terminatingChildren.add(promise);
    const cleanup = (): void => {
      this.terminatingChildren.delete(promise);
    };
    void promise.then(cleanup, cleanup);
    return promise;
  }

  private killChildQuietly(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child) return Promise.resolve();
    return this.trackTermination(this.terminateChild(child));
  }

  private terminateChild(child: ChildProcess): Promise<void> {
    // A program that never started (no process id) has nothing to wait for.
    const ended = (): boolean =>
      child.pid === undefined || child.exitCode !== null || child.signalCode !== null;
    const exited = new Promise<void>((resolve) => {
      if (ended()) resolve();
      else child.once("exit", () => resolve());
    });
    try {
      child.stdin?.end();
    } catch {
      // Ignore broken pipe during teardown.
    }
    try {
      child.kill("SIGTERM");
    } catch {
      return Promise.resolve();
    }
    const forceTimer = setTimeout(() => {
      if (!ended()) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }
    }, 1500);
    forceTimer.unref?.();
    let giveUp: NodeJS.Timeout | undefined;
    const waited = new Promise<void>((resolve) => {
      giveUp = setTimeout(resolve, 3000);
      giveUp.unref?.();
    });
    return Promise.race([exited, waited]).finally(() => {
      clearTimeout(forceTimer);
      clearTimeout(giveUp);
    });
  }

  private handleChunk(chunk: string): void {
    if (Buffer.byteLength(this.stdoutBuf, "utf8") + Buffer.byteLength(chunk, "utf8") > MAX_STDIO_BUFFER_BYTES) {
      const reason = "MCP stdio stdout buffer exceeded 2 MiB limit.";
      this.stdoutBuf = "";
      this.rejectAll(new Error(reason));
      // Ends in the background: this is a read callback, and the caller is told below.
      void this.killChildQuietly();
      if (!this.closedByCaller) {
        this.disconnectListener?.(reason);
      }
      return;
    }
    this.stdoutBuf += chunk;
    let nl = this.stdoutBuf.indexOf("\n");
    while (nl >= 0) {
      const line = this.stdoutBuf.slice(0, nl).trim();
      this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
      if (line) this.dispatchLine(line);
      nl = this.stdoutBuf.indexOf("\n");
    }
  }

  private writeStdinLine(payload: string, onWriteError?: (err: Error) => void): boolean {
    const child = this.child;
    const stdin = child?.stdin;
    if (!child || !stdin || stdin.destroyed || !stdin.writable) {
      const err = new Error("MCP stdio stdin stream is not writable.");
      onWriteError?.(err);
      if (child && !this.closedByCaller) {
        this.handleBrokenStdin(child, err.message);
      }
      return false;
    }
    try {
      stdin.write(`${payload}\n`, "utf8", (writeErr) => {
        if (writeErr) {
          onWriteError?.(writeErr);
          if (!this.closedByCaller) {
            this.handleBrokenStdin(child, `MCP stdio stdin write error: ${writeErr.message}`);
          }
        }
      });
      return true;
    } catch (err) {
      const normalized = err instanceof Error ? err : new Error(String(err));
      onWriteError?.(normalized);
      if (!this.closedByCaller) {
        this.handleBrokenStdin(child, `MCP stdio stdin write error: ${normalized.message}`);
      }
      return false;
    }
  }

  private sendServerRequestResult(id: string | number, result: unknown): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      result,
    });
    this.writeStdinLine(payload);
  }

  private sendServerRequestError(id: string | number, code: number, message: string): void {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    });
    this.writeStdinLine(payload);
  }

  private dispatchLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const id = msg["id"];
    // Server-initiated JSON-RPC request (carries both `method` and `id`):
    // - Always fail closed on deprecated MCP Sampling (`sampling/*`).
    // - Route MCP 2026-07-28 `elicitation/create` through the registered security handler when enabled.
    // - Reject all other server-initiated RPCs fail-closed with -32601.
    if (typeof msg["method"] === "string" && (typeof id === "number" || typeof id === "string")) {
      const method = msg["method"];
      if (!isDeprecatedSamplingMethod(method) && method === MCP_ELICITATION_METHOD && this.serverRequestHandler) {
        const rawParams = msg["params"];
        const params =
          typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
            ? (rawParams as Record<string, unknown>)
            : undefined;
        void this.serverRequestHandler({ id, method, ...(params ? { params } : {}) })
          .then((result) => {
            this.sendServerRequestResult(id, result);
          })
          .catch((err: unknown) => {
            const reason = err instanceof Error ? err.message : String(err);
            this.sendServerRequestError(id, -32602, reason);
            this.rejectedRequestListener?.({ method, id, reason });
          });
        return;
      }
      const reason = isDeprecatedSamplingMethod(method)
        ? `Deprecated MCP Sampling request "${method}" is disabled by security policy (MCP 2026-07-28).`
        : `Unsupported server-initiated MCP request "${method}" rejected by client security policy.`;
      this.sendServerRequestError(id, -32601, reason);
      this.rejectedRequestListener?.({ method, id, reason });
      return;
    }
    if (typeof msg["method"] === "string" && id === undefined) {
      const rawParams = msg["params"];
      this.notificationListener?.({
        method: msg["method"],
        ...(typeof rawParams === "object" && rawParams !== null && !Array.isArray(rawParams)
          ? { params: rawParams as Record<string, unknown> }
          : {}),
      });
      return;
    }
    if (typeof id !== "number") return;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (msg["error"] && typeof msg["error"] === "object") {
      const errObj = msg["error"] as Record<string, unknown>;
      entry.reject(new Error(String(errObj["message"] ?? "MCP JSON-RPC error")));
    } else {
      entry.resolve(msg["result"]);
    }
  }

  request<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options: McpRequestOptions = {},
  ): Promise<T> {
    if (isDeprecatedSamplingMethod(method)) {
      return Promise.reject(
        new Error(`Deprecated MCP Sampling method "${method}" is disabled (MCP 2026-07-28).`),
      );
    }
    if (!this.child?.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      return Promise.reject(new Error("MCP stdio transport is not connected."));
    }
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(mcpRequestCancelledError(method, signal));
    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<T>((resolve, reject) => {
      // Given up by the caller: the answer, if it ever comes, is dropped, and the server is
      // told it need not finish (MCP `notifications/cancelled`).
      const onAbort = (): void => {
        const entry = this.pending.get(id);
        if (!entry || !signal) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(mcpRequestCancelledError(method, signal));
        const raw: unknown = signal.reason;
        void this.notify("notifications/cancelled", {
          requestId: id,
          reason: raw instanceof Error ? raw.message : "The caller stopped.",
        }).catch(() => undefined);
      };
      const settleWith =
        <A extends unknown[]>(fn: (...args: A) => void) =>
        (...args: A): void => {
          signal?.removeEventListener("abort", onAbort);
          fn(...args);
        };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: settleWith((val: unknown) => resolve(val as T)),
        reject: settleWith(reject),
        timer,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.writeStdinLine(payload, (writeErr) => {
        const pendingEntry = this.pending.get(id);
        if (!pendingEntry) return;
        this.pending.delete(id);
        clearTimeout(pendingEntry.timer);
        pendingEntry.reject(writeErr);
      });
    });
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    this.writeStdinLine(payload);
  }

  async close(): Promise<void> {
    this.closedByCaller = true;
    this.rejectAll(new Error("MCP stdio transport closed."));
    await this.killChildQuietly();
    if (this.terminatingChildren.size > 0) {
      await Promise.allSettled([...this.terminatingChildren]);
    }
  }
}

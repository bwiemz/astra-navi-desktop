import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, resolve } from "node:path";
import { assertFileMode } from "./assertions.ts";
import { probeTargetModule, REPO_ROOT } from "./contractProbe.ts";
import { ContractMismatchError, ContractNotReadyError } from "./errors.ts";
import type { E2eSandbox } from "./sandbox.ts";

export type DaemonFraming = "ndjson" | "length-prefixed";

export interface DaemonStartOptions {
  readonly mode?: "in-process" | "subprocess";
  readonly framing?: DaemonFraming;
  readonly startupTimeoutMs?: number;
  readonly skipBackgroundTimers?: boolean;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
  /**
   * In-process only: runs on the daemon once it has started, before a client connects (to give
   * it a stand-in desktop, say). A subprocess daemon cannot be reached from here.
   */
  readonly afterStart?: (daemon: unknown) => void | Promise<void>;
}

export interface DaemonHandle {
  /** The socket path the daemon was given; on Windows nothing is made there (see `address`). */
  readonly socketPath: string;
  /** Where a client reaches it: on Windows the named pipe named after `socketPath`. */
  readonly address: DaemonAddress;
  readonly tokenPath: string;
  readonly token: string;
  rpc<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    overrideToken?: string,
  ): Promise<T>;
  rawSocketExchange(payload: Buffer | string): Promise<string>;
  stop(): Promise<void>;
}

interface DaemonInstanceLike {
  start?(): Promise<void>;
  stop?(): Promise<void>;
  close?(): Promise<void>;
  shutdown?(): Promise<void>;
}

interface DaemonRuntimeModule extends Record<string, unknown> {
  AstraDaemon?: new (options?: Record<string, unknown>) => DaemonInstanceLike;
  createAstraDaemon?: (
    options?: Record<string, unknown>,
  ) => Promise<DaemonInstanceLike> | DaemonInstanceLike;
}

/** The product's own name for a socket path on a platform (`normalizeIpcSocketPath`). */
export type IpcAddressNormalizer = (rawPath: string, platform: NodeJS.Platform) => string;

interface DaemonIpcModule extends Record<string, unknown> {
  IPC_FRAMING?: DaemonFraming;
  normalizeIpcSocketPath?: IpcAddressNormalizer;
}

/**
 * Where a client reaches a daemon started on `socketPath`, found the way the real client
 * finds it: the product's own name for that path. On Windows that is a named pipe
 * (`\\.\pipe\astranavi-<hash>`), which is not a file on disk and has no mode, so only
 * connecting to it tells that the daemon is there. Elsewhere it is the socket file, which
 * must also be there with mode 0o600, as must the token.
 */
export interface DaemonAddress {
  readonly connectTo: string;
  readonly isFile: boolean;
}

export function daemonAddressFor(
  socketPath: string,
  normalize: IpcAddressNormalizer,
  platform: NodeJS.Platform = process.platform,
): DaemonAddress {
  return { connectTo: normalize(socketPath, platform), isFile: platform !== "win32" };
}

function encodeFrame(payload: Record<string, unknown>, framing: DaemonFraming): Buffer {
  const json = JSON.stringify(payload);
  if (framing === "length-prefixed") {
    const body = Buffer.from(json, "utf8");
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(body.byteLength, 0);
    return Buffer.concat([header, body]);
  }
  return Buffer.from(`${json}\n`, "utf8");
}

/** Whether something accepts a connection at `address` (a socket file or a named pipe). */
async function tryConnectSocket(address: string): Promise<boolean> {
  return new Promise((resolveReady) => {
    const socket = createConnection(address);
    const done = (ok: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolveReady(ok);
    };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const MAX_DAEMON_LOG_BYTES = 16 * 1024;

function appendCappedText(existing: string, chunk: Buffer): string {
  const next = existing + chunk.toString("utf8");
  if (next.length <= MAX_DAEMON_LOG_BYTES) return next;
  return next.slice(next.length - MAX_DAEMON_LOG_BYTES);
}

function killDaemonTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct kill if process group no longer exists or EPERM
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Ignore if process already exited
  }
}

function destroyDaemonPipes(child: ReturnType<typeof spawn>): void {
  child.stdout?.destroy();
  child.stderr?.destroy();
  child.stdin?.destroy();
}

async function tryGetMode(filePath: string): Promise<number | null> {
  try {
    const info = await stat(filePath);
    return info.mode & 0o777;
  } catch {
    return null;
  }
}

interface WaitForDaemonReadyOptions {
  readonly isSubprocess: boolean;
  readonly hasExited?: () => {
    exited: boolean;
    code: number | null;
    signal: NodeJS.Signals | null;
  };
  readonly isListeningLineSeen?: () => boolean;
  readonly getStderr?: () => string;
  /** The product's `normalizeIpcSocketPath`: how a real client names the daemon's address. */
  readonly normalize: IpcAddressNormalizer;
}

/**
 * Waits until the daemon on `socketPath` takes a connection where a real client would make
 * one (see `daemonAddressFor`) and its token can be read, and returns the token. On POSIX
 * the socket file and the token must also have mode 0o600 first; on Windows there is no
 * socket file to look at (the pipe is not one) and no POSIX mode to read.
 *
 * A daemon takes connections and writes its token a few steps before its start() is over, and
 * until then answers `health` with `ok: false`. For one started in this process the caller has
 * already awaited start(); for a subprocess the sign is the "AstraDaemon listening on" line
 * the CLI prints once start() has returned (`isListeningLineSeen`), so that is waited for too.
 */
export async function waitForDaemonReady(
  socketPath: string,
  tokenPath: string,
  timeoutMs: number,
  options: WaitForDaemonReadyOptions,
): Promise<string> {
  const address = daemonAddressFor(socketPath, options.normalize);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exitInfo = options.hasExited?.();
    if (exitInfo?.exited) {
      const stderrText = options.getStderr?.().trim() ?? "";
      throw new Error(
        `AstraDaemon subprocess exited early (code=${String(exitInfo.code)}, signal=${String(exitInfo.signal)})${stderrText ? `: ${stderrText}` : "."}`,
      );
    }
    if (existsSync(tokenPath) && (!address.isFile || existsSync(address.connectTo))) {
      const listeningReady = options.isListeningLineSeen?.() ?? false;
      let modesSettled = true;
      if (address.isFile) {
        const [sockMode, tokMode] = await Promise.all([
          tryGetMode(address.connectTo),
          tryGetMode(tokenPath),
        ]);
        modesSettled = sockMode === 0o600 && tokMode === 0o600;
      }
      const readySignal = !options.isSubprocess || listeningReady;
      if (readySignal && modesSettled && (await tryConnectSocket(address.connectTo))) {
        const token = (await readFile(tokenPath, "utf8")).trim();
        if (token.length > 0) return token;
      }
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  const stderrText = options.getStderr?.().trim() ?? "";
  const lineNote =
    options.isSubprocess && !(options.isListeningLineSeen?.() ?? false)
      ? "; listening line not seen"
      : "";
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for AstraDaemon socket (${address.connectTo}) and token (${tokenPath})${lineNote}.${stderrText ? ` stderr: ${stderrText}` : ""}`,
  );
}

function makeRpcError(rawErr: unknown): Error {
  if (typeof rawErr === "object" && rawErr !== null) {
    const errObj = rawErr as Record<string, unknown>;
    const err = new Error(String(errObj["message"] ?? JSON.stringify(rawErr)));
    if (errObj["code"] !== undefined) {
      Object.assign(err, { code: errObj["code"] });
    }
    return err;
  }
  return new Error(String(rawErr));
}

function extractRpcResponse<T>(
  rawChunk: Buffer,
  framing: DaemonFraming,
  expectedId: number,
): { matched: boolean; value?: T; error?: Error; remaining: Buffer } {
  if (framing === "length-prefixed") {
    let offset = 0;
    while (offset + 4 <= rawChunk.byteLength) {
      const frameLen = rawChunk.readUInt32BE(offset);
      if (offset + 4 + frameLen > rawChunk.byteLength) break;
      const bodyStr = rawChunk.subarray(offset + 4, offset + 4 + frameLen).toString("utf8");
      offset += 4 + frameLen;
      const parsed = JSON.parse(bodyStr) as Record<string, unknown>;
      if (parsed["id"] === expectedId) {
        if (parsed["error"] !== undefined) {
          return {
            matched: true,
            error: makeRpcError(parsed["error"]),
            remaining: rawChunk.subarray(offset),
          };
        }
        return {
          matched: true,
          value: (parsed["result"] !== undefined ? parsed["result"] : parsed) as T,
          remaining: rawChunk.subarray(offset),
        };
      }
    }
    return { matched: false, remaining: rawChunk.subarray(offset) };
  }

  let offset = 0;
  while (offset < rawChunk.byteLength) {
    const nlIdx = rawChunk.indexOf(0x0a, offset);
    if (nlIdx === -1) break;
    const line = rawChunk.subarray(offset, nlIdx).toString("utf8").trim();
    offset = nlIdx + 1;
    if (!line) continue;
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed["id"] === expectedId) {
      if (parsed["error"] !== undefined) {
        return {
          matched: true,
          error: makeRpcError(parsed["error"]),
          remaining: rawChunk.subarray(offset),
        };
      }
      return {
        matched: true,
        value: (parsed["result"] !== undefined ? parsed["result"] : parsed) as T,
        remaining: rawChunk.subarray(offset),
      };
    }
  }
  return { matched: false, remaining: rawChunk.subarray(offset) };
}

export async function startDaemonClient(
  sandbox: E2eSandbox,
  options: DaemonStartOptions = {},
): Promise<DaemonHandle> {
  const runtimeMod = await probeTargetModule<DaemonRuntimeModule>(
    "src/daemon/runtime.ts",
    "AstraDaemon",
    ["AstraDaemon"],
  );
  const ipcMod = await probeTargetModule<DaemonIpcModule>(
    "src/daemon/ipcServer.ts",
    "DaemonIpcServer",
    [],
  );

  const socketPath = sandbox.daemonSocketPath;
  const tokenPath = sandbox.daemonTokenPath;
  const normalize = ipcMod.normalizeIpcSocketPath;
  if (typeof normalize !== "function") {
    throw new ContractMismatchError(
      "DaemonIpcServer",
      "src/daemon/ipcServer.ts",
      "Expected normalizeIpcSocketPath, which names the address a client connects to.",
    );
  }
  // Where the daemon really listens, and where a client connects: on Windows a named pipe.
  const address = daemonAddressFor(socketPath, normalize);
  await mkdir(dirname(socketPath), { recursive: true, mode: 0o700 });

  const framing: DaemonFraming = options.framing ?? ipcMod.IPC_FRAMING ?? "ndjson";
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  const mode = options.mode ?? "in-process";
  if (options.afterStart && mode !== "in-process") {
    throw new Error("afterStart needs an in-process daemon: a subprocess one cannot be reached.");
  }

  let daemonInstance: DaemonInstanceLike | null = null;
  let daemonChild: ReturnType<typeof spawn> | null = null;
  let daemonChildClosed = false;
  let daemonExited = false;
  let daemonExitCode: number | null = null;
  let daemonExitSignal: NodeJS.Signals | null = null;
  let daemonStdout = "";
  let daemonStderr = "";
  let listeningLineSeen = false;
  let stopPromise: Promise<void> | null = null;

  const stop = (): Promise<void> => {
    if (stopPromise !== null) return stopPromise;
    stopPromise = Promise.resolve().then(async () => {
      if (daemonInstance) {
        if (typeof daemonInstance.stop === "function") {
          await daemonInstance.stop();
        } else if (typeof daemonInstance.shutdown === "function") {
          await daemonInstance.shutdown();
        } else if (typeof daemonInstance.close === "function") {
          await daemonInstance.close();
        }
        daemonInstance = null;
      }
      if (daemonChild && !daemonChildClosed) {
        const child = daemonChild;
        if (child.exitCode !== null || child.signalCode !== null) {
          killDaemonTree(child, "SIGKILL");
          destroyDaemonPipes(child);
        } else {
          await new Promise<void>((resolveStop) => {
            let stopSettled = false;
            let exitPipeTimer: ReturnType<typeof setTimeout> | undefined;
            let postKillTimer: ReturnType<typeof setTimeout> | undefined;

            const onClose = (): void => {
              finishStop();
            };

            const onExit = (): void => {
              if (exitPipeTimer) return;
              exitPipeTimer = setTimeout(() => {
                if (!stopSettled && !daemonChildClosed) {
                  killDaemonTree(child, "SIGKILL");
                  destroyDaemonPipes(child);
                }
                finishStop();
              }, 150);
              exitPipeTimer.unref();
            };

            const killTimer = setTimeout(() => {
              if (daemonChildClosed) {
                finishStop();
                return;
              }
              killDaemonTree(child, "SIGKILL");
              destroyDaemonPipes(child);
              postKillTimer = setTimeout(() => {
                finishStop();
              }, 500);
              postKillTimer.unref();
            }, 2_000);
            killTimer.unref();

            function finishStop(): void {
              if (stopSettled) return;
              stopSettled = true;
              clearTimeout(killTimer);
              if (exitPipeTimer) clearTimeout(exitPipeTimer);
              if (postKillTimer) clearTimeout(postKillTimer);
              child.removeListener("close", onClose);
              child.removeListener("exit", onExit);
              resolveStop();
            }

            child.once("close", onClose);
            child.once("exit", onExit);

            killDaemonTree(child, "SIGTERM");
          });
        }
        daemonChild = null;
      }
    });
    return stopPromise;
  };

  sandbox.onDispose(stop);

  if (mode === "subprocess") {
    const cliAbs = resolve(REPO_ROOT, "src/cli/index.ts");
    if (!existsSync(cliAbs)) {
      throw new ContractNotReadyError(
        "AstraCli",
        "src/cli/index.ts",
        "Subprocess daemon mode requires src/cli/index.ts.",
      );
    }
    const child = spawn(process.execPath, [cliAbs, "daemon", "start", "--foreground"], {
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      cwd: sandbox.workspaceDir,
      env: sandbox.env(options.extraEnv),
    });
    daemonChild = child;
    child.stdout?.on("data", (chunk: Buffer) => {
      daemonStdout = appendCappedText(daemonStdout, chunk);
      if (daemonStdout.includes("AstraDaemon listening on")) {
        listeningLineSeen = true;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      daemonStderr = appendCappedText(daemonStderr, chunk);
    });
    child.once("exit", (code, signal) => {
      daemonExited = true;
      daemonExitCode = code;
      daemonExitSignal = signal;
    });
    child.once("close", () => {
      daemonChildClosed = true;
    });
  } else {
    await sandbox.scopedProcessEnv(async () => {
      const daemonOptions = {
        socketPath,
        tokenFile: tokenPath,
        dataDirOverride: sandbox.dataDir,
        startIpcServer: true,
        skipBackgroundTimers: options.skipBackgroundTimers ?? true,
      };
      if (typeof runtimeMod.createAstraDaemon === "function") {
        daemonInstance = await runtimeMod.createAstraDaemon(daemonOptions);
      } else if (typeof runtimeMod.AstraDaemon === "function") {
        daemonInstance = new runtimeMod.AstraDaemon(daemonOptions);
      } else {
        throw new ContractMismatchError(
          "AstraDaemon",
          "src/daemon/runtime.ts",
          "Expected AstraDaemon constructor or createAstraDaemon factory.",
        );
      }
      if (typeof daemonInstance.start === "function") {
        await daemonInstance.start();
      }
      try {
        await options.afterStart?.(daemonInstance);
      } catch (error) {
        // Nothing else holds this daemon yet, so a failed hook must not leave it running.
        await stop().catch(() => undefined);
        throw error;
      }
    });
  }

  const token = await waitForDaemonReady(socketPath, tokenPath, startupTimeoutMs, {
    isSubprocess: mode === "subprocess",
    hasExited: () => ({ exited: daemonExited, code: daemonExitCode, signal: daemonExitSignal }),
    isListeningLineSeen: () => listeningLineSeen,
    getStderr: () => daemonStderr,
    normalize,
  });
  if (address.isFile) {
    await assertFileMode(address.connectTo, 0o600);
    await assertFileMode(tokenPath, 0o600);
  }

  let nextId = 1;

  const rpc = async <T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    overrideToken?: string,
  ): Promise<T> => {
    const id = nextId;
    nextId += 1;
    const frame = encodeFrame(
      {
        jsonrpc: "2.0",
        id,
        method,
        params,
        token: overrideToken ?? token,
      },
      framing,
    );

    return new Promise<T>((resolveRpc, rejectRpc) => {
      const socket = createConnection(address.connectTo);
      let buffer = Buffer.alloc(0);
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        rejectRpc(new Error(`Daemon RPC "${method}" timed out after 10000ms.`));
      }, 10_000);

      const finish = (err: Error | null, val?: T): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) rejectRpc(err);
        else resolveRpc(val as T);
      };

      socket.once("connect", () => {
        socket.write(frame);
      });
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        try {
          const res = extractRpcResponse<T>(buffer, framing, id);
          buffer = Buffer.from(res.remaining);
          if (res.matched) {
            finish(res.error ?? null, res.value);
          }
        } catch (parseErr) {
          finish(parseErr instanceof Error ? parseErr : new Error(String(parseErr)));
        }
      });
      socket.once("error", (err) => finish(err));
      socket.once("close", () => {
        if (!settled) {
          finish(new Error(`Daemon socket closed before responding to "${method}".`));
        }
      });
    });
  };

  const rawSocketExchange = async (payload: Buffer | string): Promise<string> => {
    return new Promise<string>((resolveRaw, rejectRaw) => {
      const socket = createConnection(address.connectTo);
      const chunks: Buffer[] = [];
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolveRaw(Buffer.concat(chunks).toString("utf8"));
      }, 1_000);

      socket.once("connect", () => {
        socket.write(payload);
      });
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        const text = Buffer.concat(chunks).toString("utf8");
        if (text.includes("\n")) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.destroy();
          resolveRaw(text);
        }
      });
      socket.once("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rejectRaw(err);
      });
      socket.once("close", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveRaw(Buffer.concat(chunks).toString("utf8"));
      });
    });
  };

  return {
    socketPath,
    address,
    tokenPath,
    token,
    rpc,
    rawSocketExchange,
    stop,
  };
}

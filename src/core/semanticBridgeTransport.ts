import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

const MAX_NATIVE_MSG_BYTES = 1024 * 1024;

export const NATIVE_HOST_NAME = "app.astranavi.dom_bridge";

export type NativeBrowserBridgeAction =
  | "read-page"
  | "ping"
  | "webmcp-discover"
  | "webmcp-invoke"
  | "click"
  | "fill"
  | "navigate";

export interface NativeBrowserBridgeRequest {
  id: string;
  action: NativeBrowserBridgeAction;
  url?: string;
  targetUrl?: string;
  selector?: string;
  text?: string;
  backgroundTab?: boolean;
  active?: boolean;
  tabId?: number;
  frameId?: number;
  expectedOrigin?: string;
  documentSessionNonce?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
}

export interface NativeBrowserBridgeResponse<TData = Record<string, unknown>> {
  ok: boolean;
  data?: TData | Record<string, unknown> | null;
  detail?: string;
  error?: string;
  errorCode?: string;
}

/** Encodes a Chrome/Firefox Native Messaging 32-bit LE length-prefixed JSON payload. */
export function encodeNativeMessage(payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  if (json.length > MAX_NATIVE_MSG_BYTES) {
    throw new Error("Native messaging payload exceeded 1 MiB limit.");
  }
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(json.length, 0);
  return Buffer.concat([lenBuf, json]);
}

/** Decodes complete Native Messaging frames, returning remaining partial bytes. */
export function decodeNativeMessages(buffer: Buffer): { messages: unknown[]; rest: Buffer } {
  const messages: unknown[] = [];
  let offset = 0;
  while (offset + 4 <= buffer.length) {
    const len = buffer.readUInt32LE(offset);
    if (len > MAX_NATIVE_MSG_BYTES) {
      return { messages, rest: Buffer.alloc(0) };
    }
    if (offset + 4 + len > buffer.length) break;
    const raw = buffer.subarray(offset + 4, offset + 4 + len).toString("utf8");
    offset += 4 + len;
    try {
      messages.push(JSON.parse(raw) as unknown);
    } catch {
      // skip invalid JSON
    }
  }
  return { messages, rest: buffer.subarray(offset) };
}

/**
 * Returns the standard cross-platform Chrome/Chromium/Brave/Edge/Firefox native messaging
 * host manifest paths where `app.astranavi.dom_bridge` is registered (`browser-bridge/install-host.mjs`).
 */
export function nativeBrowserDomManifestPaths(
  options: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    configHome?: string;
    localAppData?: string;
  } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  if (platform === "win32") {
    const localAppData =
      options.localAppData ?? process.env["LOCALAPPDATA"] ?? join(home, "AppData", "Local");
    const manifestDir = join(localAppData, "AstraNavi", "BrowserBridge");
    return [
      join(manifestDir, `${NATIVE_HOST_NAME}.chrome.json`),
      join(manifestDir, `${NATIVE_HOST_NAME}.firefox.json`),
    ];
  }
  if (platform === "darwin") {
    const lib = join(home, "Library", "Application Support");
    return [
      join(lib, "Google", "Chrome", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
      join(lib, "Chromium", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
      join(lib, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
      join(lib, "Microsoft Edge", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
      join(lib, "Mozilla", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    ];
  }
  const configHome = options.configHome ?? process.env["XDG_CONFIG_HOME"] ?? join(home, ".config");
  return [
    join(configHome, "google-chrome", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    join(configHome, "chromium", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    join(configHome, "BraveSoftware", "Brave-Browser", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    join(configHome, "microsoft-edge", "NativeMessagingHosts", `${NATIVE_HOST_NAME}.json`),
    join(home, ".mozilla", "native-messaging-hosts", `${NATIVE_HOST_NAME}.json`),
  ];
}

/**
 * Per-user Windows named-pipe discovery directory (`%LOCALAPPDATA%\AstraNavi\BrowserBridge\pipes`),
 * kept strictly outside the app's `dataDir` and matching `browser-bridge/native-host.mjs`.
 */
export function windowsDomBridgePipeRegistryDir(localAppData?: string, homeDir = homedir()): string {
  const base = localAppData ?? process.env["LOCALAPPDATA"] ?? join(homeDir, "AppData", "Local");
  return join(base, "AstraNavi", "BrowserBridge", "pipes");
}

/**
 * Where the browser's native-messaging host listens: a socket, never under the data folder.
 * It is `$XDG_RUNTIME_DIR/astra-navi/dom-bridge.sock` where the session has a runtime folder
 * (Linux), else in the user's cache folder (`~/Library/Caches/astra-navi` on macOS,
 * `$XDG_CACHE_HOME/astra-navi` or `~/.cache/astra-navi` elsewhere); a named pipe on Windows.
 * `browser-bridge/native-host.mjs` works out the same path: keep the two alike.
 */
export function defaultDomBridgeSocketPath(platform = process.platform): string {
  const override = process.env["ASTRA_NAVI_DOM_SOCKET"];
  if (override) return override;
  if (platform === "win32") return "\\\\.\\pipe\\astra-navi-dom-bridge";
  const runtime = process.env["XDG_RUNTIME_DIR"];
  if (runtime && isAbsolute(runtime)) return join(runtime, "astra-navi", "dom-bridge.sock");
  if (platform === "darwin") {
    return join(homedir(), "Library", "Caches", "astra-navi", "dom-bridge.sock");
  }
  const cache = process.env["XDG_CACHE_HOME"];
  const base = cache && isAbsolute(cache) ? cache : join(homedir(), ".cache");
  return join(base, "astra-navi", "dom-bridge.sock");
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Discovers active browser native-host endpoints in preference order:
 * - Primary socket/pipe first
 * - On POSIX: sibling `<stem>.*.sock` sockets sorted newest-first
 * - On Windows: active named pipes recorded in `%LOCALAPPDATA%\AstraNavi\BrowserBridge\pipes\pipe-*.json`
 *   (filtering malformed entries and dead PIDs).
 */
export function discoverDomBridgeEndpoints(
  primary: string,
  options: {
    platform?: NodeJS.Platform;
    registryDir?: string;
    isPidAlive?: (pid: number) => boolean;
  } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const seen = new Set<string>([primary]);
  const candidates = [primary];

  if (platform === "win32") {
    const dir = options.registryDir ?? windowsDomBridgePipeRegistryDir();
    const aliveCheck = options.isPidAlive ?? defaultIsPidAlive;
    try {
      const entries = readdirSync(dir)
        .filter((f) => /^pipe-\d+\.json$/.test(f))
        .map((f) => {
          const full = join(dir, f);
          return { full, mtime: statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      for (const entry of entries) {
        try {
          const parsed = JSON.parse(readFileSync(entry.full, "utf8")) as {
            pipePath?: unknown;
            pid?: unknown;
          };
          const pipePath = typeof parsed.pipePath === "string" ? parsed.pipePath.trim() : "";
          const pid = typeof parsed.pid === "number" ? parsed.pid : -1;
          if (!pipePath.startsWith("\\\\.\\pipe\\") || !aliveCheck(pid) || seen.has(pipePath)) {
            continue;
          }
          seen.add(pipePath);
          candidates.push(pipePath);
        } catch {
          // ignore malformed/transient pipe registry entry
        }
      }
    } catch {
      // missing or unreadable registry dir: fall back to primary pipe only
    }
    return candidates;
  }

  try {
    const dir = dirname(primary);
    const prefix = `${basename(primary, ".sock")}.`;
    const siblings = readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && f.endsWith(".sock"))
      .map((f) => ({ p: join(dir, f), m: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
      .map((e) => e.p);
    for (const p of siblings) {
      if (!seen.has(p)) {
        seen.add(p);
        candidates.push(p);
      }
    }
  } catch {
    // missing dir or unreadable siblings: try primary only
  }
  return candidates;
}

/**
 * Detects whether the `app.astranavi.dom_bridge` native messaging host is registered on disk
 * (or its runtime socket/pipe already exists) without ever throwing when uninstalled.
 */
export function detectNativeBrowserDomHost(
  options: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    configHome?: string;
    localAppData?: string;
    socketPath?: string;
    registryDir?: string;
  } = {},
): { registered: boolean; manifestPaths: string[]; socketPresent: boolean } {
  const platform = options.platform ?? process.platform;
  const candidates = nativeBrowserDomManifestPaths(options);
  const found: string[] = [];
  for (const path of candidates) {
    try {
      if (existsSync(path)) found.push(path);
    } catch {
      // ignore permission/probe errors
    }
  }
  let socketPresent: boolean;
  if (platform === "win32") {
    const primary = options.socketPath ?? defaultDomBridgeSocketPath(platform);
    const registryDir =
      options.registryDir ?? windowsDomBridgePipeRegistryDir(options.localAppData, options.homeDir);
    socketPresent = discoverDomBridgeEndpoints(primary, { platform, registryDir }).length > 1;
  } else {
    const sock = options.socketPath ?? defaultDomBridgeSocketPath(platform);
    try {
      socketPresent = existsSync(sock);
    } catch {
      socketPresent = false;
    }
  }
  return {
    registered: found.length > 0 || socketPresent,
    manifestPaths: found,
    socketPresent,
  };
}

/** Sends a single Native Messaging request across discovered bridge sockets/pipes. */
export async function sendNativeBridgeSocketRequest<TData = Record<string, unknown>>(
  primarySocketPath: string,
  req: NativeBrowserBridgeRequest,
  timeoutMs: number,
  options: {
    platform?: NodeJS.Platform;
    registryDir?: string;
    isPidAlive?: (pid: number) => boolean;
  } = {},
): Promise<NativeBrowserBridgeResponse<TData>> {
  const candidates = discoverDomBridgeEndpoints(primarySocketPath, options);
  const tryOne = (targetSocket: string): Promise<NativeBrowserBridgeResponse<TData>> =>
    new Promise((resolve, reject) => {
      const socket = connect(targetSocket);
      let recv = Buffer.alloc(0);
      let settled = false;
      const finish = (err: Error | null, value: NativeBrowserBridgeResponse<TData> | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (err) reject(err);
        else resolve(value ?? { ok: false, error: "Empty browser bridge response." });
      };
      const timer = setTimeout(
        () => finish(new Error(`Browser DOM bridge timed out waiting for ${NATIVE_HOST_NAME}.`), null),
        timeoutMs,
      );
      socket.on("connect", () => {
        socket.write(encodeNativeMessage(req));
      });
      socket.on("data", (chunk: Buffer) => {
        recv = Buffer.concat([recv, chunk]);
        const decoded = decodeNativeMessages(recv);
        recv = Buffer.from(decoded.rest);
        for (const msg of decoded.messages) {
          if (typeof msg !== "object" || msg === null) continue;
          const record = msg as Record<string, unknown>;
          if (record["id"] !== req.id) continue;
          if (record["ok"] !== true) {
            finish(null, {
              ok: false,
              error: String(record["error"] ?? "Browser DOM bridge failed."),
              ...(typeof record["errorCode"] === "string"
                ? { errorCode: record["errorCode"] }
                : {}),
            });
            return;
          }
          const data = record["data"] as TData | Record<string, unknown> | undefined;
          const detail = typeof record["detail"] === "string" ? record["detail"] : undefined;
          finish(null, { ok: true, data: data ?? null, ...(detail ? { detail } : {}) });
          return;
        }
      });
      socket.on("error", (err) => finish(err, null));
      socket.on("end", () =>
        finish(new Error("Browser DOM bridge disconnected before replying."), null),
      );
    });

  let lastErr: unknown;
  for (const candidate of candidates) {
    try {
      return await tryOne(candidate);
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ECONNREFUSED") throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Browser DOM bridge unavailable.");
}

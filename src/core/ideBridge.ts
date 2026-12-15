import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  statSync,
} from "node:fs";
import { lstat, mkdir, readFile, readlink, stat, unlink } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileDurably } from "./durableFile.ts";
import {
  applyHardenedHttpServerTimeouts,
  buildHardenedHttpServerOptions,
  validateHttpHostHeader,
} from "./listenerSecurity.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { withoutSecrets } from "./secrets.ts";
import { windowsSystemProgram } from "./windowsPrograms.ts";

export const IDE_BRIDGE_PROTOCOL_VERSION = 1;
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_TEST_OUTPUT_CHARS = 32 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
/**
 * Aligned strictly inside the 30s `PluginSandbox` ceiling so the bridge and VS Code runner
 * always terminate process groups and return structured JSON before the sandbox kills the plugin.
 */
export const DEFAULT_TEST_TIMEOUT_MS = 20_000;
export const MIN_TEST_TIMEOUT_MS = 1_000;
export const MAX_TEST_TIMEOUT_MS = 25_000;
export const DEFAULT_MAX_BRIDGE_SESSIONS = 8;
export const MAX_DIAGNOSTIC_FILES_PER_SESSION = 500;
export const MAX_DIAGNOSTICS_PER_FILE = 200;
export const MAX_TOTAL_DIAGNOSTICS_PER_SESSION = 5_000;
const MAX_DIAGNOSTIC_FILE_PATH_CHARS = 1_024;
const MAX_DIAGNOSTIC_URI_CHARS = 1_024;
const MAX_DIAGNOSTIC_MESSAGE_CHARS = 1_000;
const MAX_DIAGNOSTIC_SOURCE_CHARS = 80;
const MAX_DIAGNOSTIC_CODE_CHARS = 64;
const MAX_SESSION_WORKSPACES = 64;
const MAX_SESSION_CAPABILITIES = 32;
const CANCEL_RPC_SETTLE_MS = 1_500;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

export class IdeTestRunConflictError extends Error {
  readonly statusCode = 409;
  constructor(message = "A test run is already in progress.", options?: ErrorOptions) {
    super(message, options);
    this.name = "IdeTestRunConflictError";
  }
}

export type IdeDiagnosticSeverity = "error" | "warning" | "info" | "hint";

export interface IdeDiagnostic {
  file: string;
  uri?: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  severity: IdeDiagnosticSeverity;
  message: string;
  source?: string;
  code?: string | number;
}

export interface IdeRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface IdeSymbolInfo {
  name: string;
  kind: string;
  detail?: string;
  containerName?: string;
  range: IdeRange;
  selectionRange?: IdeRange;
}

export interface IdeLocation {
  file: string;
  line: number;
  column: number;
  endLine?: number;
  endColumn?: number;
}

export interface IdeCursorContext {
  file: string;
  uri?: string;
  languageId: string;
  line: number;
  column: number;
  lineText: string;
  selection: string;
  word?: string;
  symbol: IdeSymbolInfo | null;
  enclosingSymbol?: IdeSymbolInfo | null;
  hover?: string[];
  definitions?: IdeLocation[];
  active?: boolean;
}

export interface IdeTestFailure {
  name: string;
  file?: string;
  line?: number;
  message: string;
}

export interface IdeTestRunResult {
  ok: boolean;
  runner: string;
  exitCode: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  failures: IdeTestFailure[];
  output: string;
  summary: string;
  via: "ide" | "direct";
  timedOut?: boolean;
  cancelled?: boolean;
  command?: string;
}

export interface IdeBridgeState {
  port: number;
  token: string;
  pid: number;
  protocolVersion: number;
  host: "127.0.0.1";
  startedAt: string;
}

export interface IdeConnectedClientView {
  sessionId: string;
  clientId: string;
  ide: string;
  ideVersion?: string;
  extensionVersion?: string;
  protocolVersion: number;
  workspaces: string[];
  capabilities: string[];
  connectedAt: string;
  lastSeenAt: string;
}

/** What her presence may know of an IDE: its kind, its open folders, when it was last heard. */
export type IdePresenceClientView = Pick<
  IdeConnectedClientView,
  "ide" | "workspaces" | "lastSeenAt"
>;

export interface IdeDiagnosticsQuery {
  workspace?: string;
  file?: string;
  severity?: IdeDiagnosticSeverity;
}

export interface IdeDiagnosticsResponse {
  ok: boolean;
  diagnostics: IdeDiagnostic[];
  total: number;
  errors: number;
  warnings: number;
  info: number;
  hints: number;
  source: "ide" | "none";
  clientId?: string;
  reason?: string;
}

export interface IdeCursorQuery {
  workspace?: string;
  includeHover?: boolean;
  includeDefinitions?: boolean;
}

export interface IdeCursorResponse {
  ok: boolean;
  cursor: IdeCursorContext | null;
  source: "ide" | "none";
  clientId?: string;
  reason?: string;
}

export interface IdeOpenLocationQuery {
  workspace?: string;
  file: string;
  line: number;
  column?: number;
  preserveFocus?: boolean;
  preview?: boolean;
}

export interface IdeOpenLocationResponse {
  ok: boolean;
  file?: string;
  line?: number;
  column?: number;
  source: "ide" | "none";
  clientId?: string;
  reason?: string;
}

/**
 * One half of `openLocation`'s check: a yes with what it found, or a no. `refused: true` is a no
 * that `openLocation` throws; `refused: false` one it answers with `ok: false`.
 */
export type OpenCheck<T> = ({ ok: true } & T) | { ok: false; refused: boolean; reason: string };

export interface IdeRunTestsQuery {
  workspace: string;
  target?: string;
  filter?: string;
  command?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface IdeBridgeRedactionConfig {
  ideBridge: {
    token: string;
    bearerToken: string;
    endpoint?: string;
  };
}

export interface IdeBridgeTokenReadyEvent {
  token: string;
  endpoint: string;
  port: number;
  stateFilePath: string | null;
  redaction: IdeBridgeRedactionConfig;
}

export interface RemoteWorkspaceMapping {
  /** Remote authority, e.g. `"ssh-remote+devbox"` or `"wsl+Ubuntu"`. */
  remoteAuthority: string;
  /** Absolute POSIX root path on the remote host/distro, e.g. `"/home/dev/project"`. */
  remoteRoot: string;
  /** Canonical local host directory mapped to `remoteRoot`, e.g. `"/mnt/devbox/project"`. */
  localRoot: string;
}

export interface IdeBridgeContextSnapshot {
  clients: IdeConnectedClientView[];
  workspaces: string[];
  cursor: IdeCursorContext | null;
  diagnostics: IdeDiagnostic[];
}

export interface IdeBridgeServerOptions {
  /** Port to listen on (0 = ephemeral loopback port). */
  port?: number;
  /** Override bearer token (defaults to 32 random bytes hex). */
  token?: string;
  /** Override discovery state file path (null disables writing a discovery file). */
  stateFilePath?: string | null;
  /** RPC timeout for diagnostics/cursor queries to connected IDE extensions. */
  rpcTimeoutMs?: number;
  /**
   * Explicitly approved workspace roots (static list or dynamic supplier).
   * Workspace-scoped queries must reside inside one of these roots. Whenever non-empty,
   * any workspace folder advertised by a connected IDE is strictly intersected with these roots.
   */
  allowedWorkspaces?: readonly string[] | (() => readonly string[]);
  /**
   * Opt-in Remote-SSH / WSL URI mappings (`vscode-remote://ssh-remote+<host>/...` and
   * `vscode-remote://wsl+<distro>/...` -> canonical local host paths).
   * Defaults to `[]` (fail-closed: all remote URIs are rejected unless explicitly mapped
   * AND strictly intersected with `allowedWorkspaces`).
   */
  remoteWorkspaceMap?:
    | readonly RemoteWorkspaceMapping[]
    | (() => readonly RemoteWorkspaceMapping[]);
  /**
   * Whether workspaces opened in actively connected IDE sessions are permitted when
   * `allowedWorkspaces` is empty. Defaults to `false` (fail closed). Even when `true`,
   * connected IDE workspaces can NEVER widen a non-empty `allowedWorkspaces` list.
   */
  allowConnectedIdeWorkspaces?: boolean;
  /** Maximum concurrent WebSocket IDE sessions (default 8). Excess upgrades receive HTTP 503. */
  maxSessions?: number;
  /** Maximum distinct files cached in `diagnosticsByFile` per session (default 500). */
  maxDiagnosticFilesPerSession?: number;
  /** Maximum diagnostics cached per file per session (default 200). */
  maxDiagnosticsPerFile?: number;
  /** Maximum total diagnostics cached across all files per session (default 5000). */
  maxTotalDiagnosticsPerSession?: number;
  /**
   * Optional callback invoked upon start with the active per-session bearer token and
   * `ConfigRedactionSource`-compatible `ideBridge` entry so `supportBundle.ts` always redacts it.
   */
  onTokenReady?: (event: IdeBridgeTokenReadyEvent) => void;
  /** Optional callback invoked when the server stops. */
  onStop?: () => void;
}

// ---------- Discovery State Path (strictly outside sealed dataDir) ----------

/**
 * Default discovery state file path for Astra's IDE Bridge.
 * Kept strictly outside the sealed data directory (`~/.local/share/astra-navi`),
 * matching `defaultDomBridgeSocketPath()` in `semanticBridge.ts`.
 */
export function defaultIdeBridgeStatePath(platform: NodeJS.Platform = process.platform): string {
  const override = process.env["ASTRA_IDE_BRIDGE_STATE"]?.trim();
  if (override) return override;
  if (platform === "win32") {
    const localAppData = process.env["LOCALAPPDATA"]?.trim();
    const base =
      localAppData && isAbsolute(localAppData)
        ? localAppData
        : join(homedir(), "AppData", "Local");
    return join(base, "astra-navi", "ide-bridge.json");
  }
  const runtime = process.env["XDG_RUNTIME_DIR"]?.trim();
  if (runtime && isAbsolute(runtime)) {
    return join(runtime, "astra-navi", "ide-bridge.json");
  }
  if (platform === "darwin") {
    return join(homedir(), "Library", "Caches", "astra-navi", "ide-bridge.json");
  }
  const cache = process.env["XDG_CACHE_HOME"]?.trim();
  const base = cache && isAbsolute(cache) ? cache : join(homedir(), ".cache");
  return join(base, "astra-navi", "ide-bridge.json");
}

export async function readIdeBridgeState(
  statePath = defaultIdeBridgeStatePath(),
): Promise<IdeBridgeState | null> {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const port = parsed["port"];
    const token = parsed["token"];
    const pid = parsed["pid"];
    const protocolVersion = parsed["protocolVersion"];
    if (
      typeof port !== "number" ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      typeof token !== "string" ||
      token.trim().length < 16 ||
      typeof pid !== "number" ||
      !Number.isInteger(pid) ||
      pid <= 0 ||
      typeof protocolVersion !== "number"
    ) {
      return null;
    }
    return {
      port,
      token,
      pid,
      protocolVersion,
      host: "127.0.0.1",
      startedAt: typeof parsed["startedAt"] === "string" ? parsed["startedAt"] : "",
    };
  } catch {
    return null;
  }
}

// ---------- Canonical Path Containment (top-down symlink + dangling + loop safe) ----------

function safePercentDecode(raw: string, maxPasses = 64): string {
  let cur = raw;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = cur.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
          try {
            return decodeURIComponent(one);
          } catch {
            return one;
          }
        });
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

const FILE_URI_PREFIX_RE =
  /^file:(?:\/\/|\/|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;

export function decodeFileUriInput(raw: string): string {
  const trimmed = raw.trim();
  let candidate = trimmed;
  if (!FILE_URI_PREFIX_RE.test(candidate)) {
    if (!/^file%3a/i.test(candidate)) return raw;
    candidate = safePercentDecode(candidate);
    if (!FILE_URI_PREFIX_RE.test(candidate)) return raw;
  }
  let decodedPath: string;
  const afterScheme = candidate.slice(5);
  if (/^\/\/(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^\/\/(?:~|%7e)/i, "")}`;
  } else if (/^(?:~|%7e)(?:[\\/]|%2f|%5c|$)/i.test(afterScheme)) {
    decodedPath = `~${afterScheme.replace(/^(?:~|%7e)/i, "")}`;
  } else {
    try {
      decodedPath = fileURLToPath(candidate);
    } catch {
      decodedPath = candidate.replace(/^file:\/\/(?:localhost)?|^file:/i, "");
    }
  }
  let decoded = safePercentDecode(decodedPath);
  const slashNorm = decoded.replace(/\\/g, "/");
  if (/^\/+~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/+(?=~(?:\/|$))/, "");
  } else if (/^~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm;
  } else if (process.platform !== "win32" && /^\/?[A-Za-z]:~(?:\/|$)/.test(slashNorm)) {
    decoded = slashNorm.replace(/^\/?[A-Za-z]:(?=~(?:\/|$))/, "");
  }
  return decoded;
}

/**
 * A canonical path names a real file the way the system does: `C:\Users\…` on Windows, as
 * `join`, `dirname` and the IDE give it, not `C:/Users/…`. The walk itself works on `/`.
 */
function withSystemSeparators(path: string): string {
  return sep === "\\" ? path.replace(/\//g, "\\") : path;
}

export function resolveCanonicalPathSync(inputPath: string): { path: string; loop: boolean } {
  const clean = decodeFileUriInput(inputPath).replace(/\\/g, "/");
  if (!isAbsolute(clean)) return { path: clean, loop: false };
  let currentRoot = (parse(clean).root || "/").replace(/\\/g, "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string =>
    segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;

  const queue = clean
    .slice(currentRoot.length)
    .split(/\/+/)
    .filter((s) => s.length > 0 && s !== ".");
  let dotDotCount = 0;
  for (const s of queue) {
    if (s === "..") dotDotCount += 1;
  }

  const resolvedSegs: string[] = [];
  let missingDepth = 0;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === ".") continue;
    if (seg === "..") {
      dotDotCount -= 1;
      if (missingDepth > 0) missingDepth -= 1;
      if (resolvedSegs.length > 0) resolvedSegs.pop();
      continue;
    }
    if (missingDepth > 0) {
      if (dotDotCount === 0) {
        resolvedSegs.push(seg, ...queue);
        break;
      }
      resolvedSegs.push(seg);
      missingDepth += 1;
      continue;
    }
    resolvedSegs.push(seg);
    const candidate = buildPath(resolvedSegs);
    let st;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingDepth = 1;
        if (dotDotCount === 0 && queue.length > 0) {
          resolvedSegs.push(...queue);
          break;
        }
      }
      continue;
    }
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > 64) return { path: withSystemSeparators(candidate), loop: true };
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(candidate);
      } catch {
        return { path: withSystemSeparators(candidate), loop: true };
      }
      let targetNorm = rawTarget.replace(/\\/g, "/");
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      const targetRoot = parse(targetNorm).root;
      if (targetRoot) {
        currentRoot = targetRoot.replace(/\\/g, "/");
        currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm
          .slice(targetRoot.length)
          .split(/\/+/)
          .filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else if (targetNorm.startsWith("/")) {
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else {
        resolvedSegs.pop();
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      }
    }
  }

  return { path: withSystemSeparators(buildPath(resolvedSegs)), loop: false };
}

/**
 * `resolveCanonicalPathSync` with fs.promises, for the file half of `openLocation`, which the
 * main process asks before it shows a jump and must not block on a slow folder. The same walk
 * line for line: a change to one is a change to both.
 */
async function resolveCanonicalPath(inputPath: string): Promise<{ path: string; loop: boolean }> {
  const clean = decodeFileUriInput(inputPath).replace(/\\/g, "/");
  if (!isAbsolute(clean)) return { path: clean, loop: false };
  let currentRoot = (parse(clean).root || "/").replace(/\\/g, "/");
  let currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
  const buildPath = (segs: readonly string[]): string =>
    segs.length === 0 ? currentRoot : `${currentRootPrefix}${segs.join("/")}`;

  const queue = clean
    .slice(currentRoot.length)
    .split(/\/+/)
    .filter((s) => s.length > 0 && s !== ".");
  let dotDotCount = 0;
  for (const s of queue) {
    if (s === "..") dotDotCount += 1;
  }

  const resolvedSegs: string[] = [];
  let missingDepth = 0;
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === ".") continue;
    if (seg === "..") {
      dotDotCount -= 1;
      if (missingDepth > 0) missingDepth -= 1;
      if (resolvedSegs.length > 0) resolvedSegs.pop();
      continue;
    }
    if (missingDepth > 0) {
      if (dotDotCount === 0) {
        resolvedSegs.push(seg, ...queue);
        break;
      }
      resolvedSegs.push(seg);
      missingDepth += 1;
      continue;
    }
    resolvedSegs.push(seg);
    const candidate = buildPath(resolvedSegs);
    let st;
    try {
      st = await lstat(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        missingDepth = 1;
        if (dotDotCount === 0 && queue.length > 0) {
          resolvedSegs.push(...queue);
          break;
        }
      }
      continue;
    }
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > 64) return { path: withSystemSeparators(candidate), loop: true };
      let rawTarget: string;
      try {
        rawTarget = await readlink(candidate);
      } catch {
        return { path: withSystemSeparators(candidate), loop: true };
      }
      let targetNorm = rawTarget.replace(/\\/g, "/");
      if (/^\/\/\?\/UNC\//i.test(targetNorm)) {
        targetNorm = `//${targetNorm.slice(8)}`;
      } else if (/^\/\/[?.]\//.test(targetNorm)) {
        targetNorm = targetNorm.slice(4);
      }
      const targetRoot = parse(targetNorm).root;
      if (targetRoot) {
        currentRoot = targetRoot.replace(/\\/g, "/");
        currentRootPrefix = currentRoot.endsWith("/") ? currentRoot : `${currentRoot}/`;
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm
          .slice(targetRoot.length)
          .split(/\/+/)
          .filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else if (targetNorm.startsWith("/")) {
        resolvedSegs.length = 0;
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      } else {
        resolvedSegs.pop();
        missingDepth = 0;
        const targetSegs = targetNorm.split(/\/+/).filter((s) => s.length > 0 && s !== ".");
        for (const ts of targetSegs) {
          if (ts === "..") dotDotCount += 1;
        }
        queue.unshift(...targetSegs);
      }
    }
  }

  return { path: withSystemSeparators(buildPath(resolvedSegs)), loop: false };
}

export function normalizeCompare(input: string): string {
  const norm = input.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

export function isNormalizedInside(pathNorm: string, folderNorm: string): boolean {
  return (
    pathNorm === folderNorm ||
    pathNorm.startsWith(folderNorm.endsWith("/") ? folderNorm : `${folderNorm}/`)
  );
}

export function isPathInsideWorkspace(targetPath: string, workspaceDir: string): boolean {
  if (!targetPath || !workspaceDir || targetPath.includes("\0") || workspaceDir.includes("\0")) {
    return false;
  }
  const cleanTarget = decodeFileUriInput(targetPath);
  const cleanWorkspace = decodeFileUriInput(workspaceDir);
  const wsResolved = resolve(cleanWorkspace);
  const targetResolved = resolve(wsResolved, cleanTarget);
  if (!isNormalizedInside(normalizeCompare(targetResolved), normalizeCompare(wsResolved))) {
    return false;
  }
  const wsCanon = resolveCanonicalPathSync(wsResolved);
  if (wsCanon.loop) return false;
  const rawJoined = isAbsolute(cleanTarget) ? cleanTarget : join(wsResolved, cleanTarget);
  const targetCanon = resolveCanonicalPathSync(rawJoined);
  if (targetCanon.loop) return false;
  return isNormalizedInside(normalizeCompare(targetCanon.path), normalizeCompare(wsCanon.path));
}

export function canonicalizeWorkspaceDir(workspaceDir: string): string {
  if (!workspaceDir || typeof workspaceDir !== "string" || workspaceDir.includes("\0")) {
    throw new Error("Invalid workspace path.");
  }
  const decoded = decodeFileUriInput(workspaceDir).trim();
  if (!decoded || !isAbsolute(decoded)) {
    throw new Error("Workspace path must be an absolute directory path.");
  }
  const canon = resolveCanonicalPathSync(resolve(decoded));
  if (canon.loop) {
    throw new Error("Refused workspace path with a symbolic link loop.");
  }
  let st;
  try {
    st = statSync(canon.path);
  } catch {
    throw new Error(`Workspace directory does not exist: ${canon.path}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Workspace path is not a directory: ${canon.path}`);
  }
  return canon.path;
}

/**
 * `canonicalizeWorkspaceDir` that looks each folder up on disk once: one message's folders feed
 * both the allowed list and her presence list, and a slow network folder blocks the event loop.
 * A folder that failed fails the same way again.
 */
export function canonicalizeEachOnce(): (dir: string) => string {
  const seen = new Map<string, { canon: string } | { error: unknown }>();
  return (dir) => {
    let found = seen.get(dir);
    if (!found) {
      try {
        found = { canon: canonicalizeWorkspaceDir(dir) };
      } catch (error) {
        found = { error };
      }
      seen.set(dir, found);
    }
    if ("error" in found) throw found.error;
    return found.canon;
  };
}

/**
 * The canonical folders among `dirs`, looked up with fs.promises, in order and without repeats:
 * `canonicalizeWorkspaceDir` for roots that are passed over when they fail. A blank, relative,
 * missing or looping entry, or one that is not a folder, is left out, never an error.
 */
async function canonicalFoldersAsync(dirs: readonly unknown[]): Promise<string[]> {
  const found = await Promise.all(
    dirs.map(async (dir): Promise<string | null> => {
      if (typeof dir !== "string" || !dir.trim() || dir.includes("\0")) return null;
      const decoded = decodeFileUriInput(dir).trim();
      if (!decoded || !isAbsolute(decoded)) return null;
      const canon = await resolveCanonicalPath(resolve(decoded));
      if (canon.loop) return null;
      try {
        return (await stat(canon.path)).isDirectory() ? canon.path : null;
      } catch {
        return null;
      }
    }),
  );
  return [...new Set(found.filter((dir): dir is string => dir !== null))];
}

/** Whether canonical `path` lies inside canonical `folder`: by name alone, with no lookup. */
function isInsideCanonical(path: string, folder: string): boolean {
  return isNormalizedInside(normalizeCompare(path), normalizeCompare(folder));
}

// ---------- Opt-In VS Code Remote-SSH / WSL Workspace URI Mapping (Fail-Closed) ----------

const VSCODE_REMOTE_SCHEME_RE = /^vscode-remote:\/\//i;
const VALID_REMOTE_AUTHORITY_RE = /^(?:ssh-remote|wsl)\+[A-Za-z0-9._:@-]+$/i;

export function isVscodeRemoteUri(raw: string): boolean {
  return typeof raw === "string" && VSCODE_REMOTE_SCHEME_RE.test(raw.trim());
}

function normalizeRemotePosixPath(rawPath: string): string | null {
  if (!rawPath || rawPath.includes("\0") || hasControlChars(rawPath) || rawPath.includes("\\")) {
    return null;
  }
  const decoded = safePercentDecode(rawPath);
  if (
    !decoded ||
    decoded.includes("\0") ||
    hasControlChars(decoded) ||
    decoded.includes("\\") ||
    !decoded.startsWith("/")
  ) {
    return null;
  }
  // Reject ANY `..` segment on both raw and decoded forms so traversal is always fail-closed.
  for (const variant of [rawPath, decoded]) {
    if (variant.split("/").some((seg) => seg === "..")) {
      return null;
    }
  }
  const collapsed = decoded.replace(/\/+/g, "/");
  return collapsed.length > 1 && collapsed.endsWith("/") ? collapsed.slice(0, -1) : collapsed;
}

function parseVscodeRemoteUri(rawUri: string): { authority: string; remotePath: string } | null {
  if (typeof rawUri !== "string") return null;
  if (rawUri.includes("\0") || hasControlChars(rawUri)) return null;
  const trimmed = rawUri.trim();
  if (!VSCODE_REMOTE_SCHEME_RE.test(trimmed) || trimmed.length > MAX_DIAGNOSTIC_URI_CHARS) {
    return null;
  }
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("\\")) {
    return null;
  }
  const rest = trimmed.slice("vscode-remote://".length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return null;
  const rawAuthority = rest.slice(0, slashIdx);
  const rawPath = rest.slice(slashIdx);

  const authority = safePercentDecode(rawAuthority).trim();
  if (!VALID_REMOTE_AUTHORITY_RE.test(authority)) {
    return null;
  }
  const remotePath = normalizeRemotePosixPath(rawPath);
  if (!remotePath) return null;
  return { authority, remotePath };
}

/**
 * Maps an opt-in VS Code Remote-SSH (`vscode-remote://ssh-remote+<host>/<remoteRoot>/...`)
 * or WSL (`vscode-remote://wsl+<distro>/<remoteRoot>/...`) URI to a canonical local path
 * strictly contained inside the mapped `localRoot` AND intersected with `allowedWorkspaces`.
 *
 * Fail-closed: returns `undefined` whenever `mappings` is empty, the authority is unmapped,
 * the path escapes `remoteRoot`, contains `..` / control chars / NUL, traverses a symlink
 * escaping `localRoot`, or falls outside `allowedWorkspaces`.
 */
export function mapRemoteWorkspaceUri(
  rawUri: string,
  mappings: readonly RemoteWorkspaceMapping[],
  allowedWorkspaces?: readonly string[],
): string | undefined {
  if (!Array.isArray(mappings) || mappings.length === 0) return undefined;
  const parsed = parseVscodeRemoteUri(rawUri);
  if (!parsed) return undefined;

  const allowedCanon: string[] = [];
  if (allowedWorkspaces && allowedWorkspaces.length > 0) {
    for (const root of allowedWorkspaces) {
      if (typeof root !== "string" || !root.trim()) continue;
      try {
        allowedCanon.push(canonicalizeWorkspaceDir(root));
      } catch {
        // ignore invalid root
      }
    }
    if (allowedCanon.length === 0) return undefined;
  }

  for (const entry of mappings) {
    if (!entry || typeof entry !== "object") continue;
    const rawAuth = typeof entry.remoteAuthority === "string" ? entry.remoteAuthority.trim() : "";
    const decodedAuth = safePercentDecode(rawAuth);
    if (!VALID_REMOTE_AUTHORITY_RE.test(decodedAuth)) continue;
    if (decodedAuth.toLowerCase() !== parsed.authority.toLowerCase()) continue;

    const normRemoteRoot =
      typeof entry.remoteRoot === "string" ? normalizeRemotePosixPath(entry.remoteRoot.trim()) : null;
    // Refuse bare `/` as remoteRoot so a mapping can never expose an entire remote filesystem.
    if (!normRemoteRoot || normRemoteRoot === "/") continue;

    if (
      parsed.remotePath !== normRemoteRoot &&
      !parsed.remotePath.startsWith(`${normRemoteRoot}/`)
    ) {
      continue;
    }

    if (typeof entry.localRoot !== "string" || !entry.localRoot.trim()) continue;
    let canonLocalRoot: string;
    try {
      canonLocalRoot = canonicalizeWorkspaceDir(entry.localRoot);
    } catch {
      continue;
    }

    if (
      allowedCanon.length > 0 &&
      !allowedCanon.some((root) => isPathInsideWorkspace(canonLocalRoot, root))
    ) {
      continue;
    }

    const relPart =
      parsed.remotePath === normRemoteRoot
        ? ""
        : parsed.remotePath.slice(normRemoteRoot.length + 1);
    const relSegs = relPart ? relPart.split("/").filter(Boolean) : [];
    if (relSegs.some((seg) => seg === "." || seg === ".." || seg.includes("\0"))) {
      return undefined;
    }

    const candidateLocal =
      relSegs.length === 0 ? canonLocalRoot : join(canonLocalRoot, ...relSegs);
    const canonTarget = resolveCanonicalPathSync(resolve(candidateLocal));
    if (canonTarget.loop) return undefined;

    if (!isPathInsideWorkspace(canonTarget.path, canonLocalRoot)) {
      return undefined;
    }
    if (
      allowedCanon.length > 0 &&
      !allowedCanon.some((root) => isPathInsideWorkspace(canonTarget.path, root))
    ) {
      return undefined;
    }
    return canonTarget.path;
  }

  return undefined;
}

/**
 * Reverse-maps a canonical local path back into its configured `vscode-remote://` URI.
 * Returns `undefined` if `localPath` does not reside inside any configured mapping's `localRoot`.
 */
export function mapLocalPathToRemoteUri(
  localPath: string,
  mappings: readonly RemoteWorkspaceMapping[],
): string | undefined {
  if (!localPath || !Array.isArray(mappings) || mappings.length === 0) return undefined;
  if (localPath.includes("\0") || hasControlChars(localPath)) return undefined;
  const canonTarget = resolveCanonicalPathSync(resolve(decodeFileUriInput(localPath)));
  if (canonTarget.loop) return undefined;

  for (const entry of mappings) {
    if (!entry || typeof entry !== "object") continue;
    const rawAuth = typeof entry.remoteAuthority === "string" ? entry.remoteAuthority.trim() : "";
    const decodedAuth = safePercentDecode(rawAuth);
    if (!VALID_REMOTE_AUTHORITY_RE.test(decodedAuth)) continue;
    const normRemoteRoot =
      typeof entry.remoteRoot === "string" ? normalizeRemotePosixPath(entry.remoteRoot.trim()) : null;
    if (!normRemoteRoot || normRemoteRoot === "/") continue;
    if (typeof entry.localRoot !== "string" || !entry.localRoot.trim()) continue;
    let canonLocalRoot: string;
    try {
      canonLocalRoot = canonicalizeWorkspaceDir(entry.localRoot);
    } catch {
      continue;
    }
    if (!isPathInsideWorkspace(canonTarget.path, canonLocalRoot)) continue;
    const rel = relative(canonLocalRoot, canonTarget.path).replace(/\\/g, "/");
    if (rel.startsWith("..") || isAbsolute(rel)) continue;
    const remotePath = rel ? `${normRemoteRoot}/${rel}` : normRemoteRoot;
    return `vscode-remote://${decodedAuth}${remotePath}`;
  }
  return undefined;
}

// ---------- Auth & HTTP Security Helpers ----------

export function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (typeof authHeader !== "string" || !expectedToken) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  const provided = match?.[1];
  if (!provided) return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(a, b);
}

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function countRawHeader(rawHeaders: readonly string[] | undefined, headerName: string): number {
  if (!Array.isArray(rawHeaders) || rawHeaders.length < 2) return 0;
  const target = headerName.toLowerCase();
  let count = 0;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if ((rawHeaders[i] ?? "").toLowerCase() === target) {
      count += 1;
    }
  }
  return count;
}

function isAllowedLoopbackHostRequest(
  req: Pick<IncomingMessage, "headers"> & { rawHeaders?: readonly string[] },
  expectedPort: number,
): boolean {
  const checked = validateHttpHostHeader(req, {
    mode: "loopback",
    expectedPort,
    allowedHosts: ["127.0.0.1"],
    allowMissingPort: true,
  });
  return checked.ok;
}

function hasDisallowedOriginRequest(
  req: Pick<IncomingMessage, "headers"> & { rawHeaders?: readonly string[] },
): boolean {
  // Native clients / Node / VS Code Extension Host do not send browser Origin headers.
  // Reject ANY Origin header (including duplicates, "null", or cross-origin values) to defeat CSRF.
  if (countRawHeader(req.rawHeaders, "origin") > 0) return true;
  const originHeader = req.headers.origin;
  if (originHeader === undefined) return false;
  if (Array.isArray(originHeader)) return true;
  return originHeader.trim() !== "" || originHeader === "";
}

function hasDuplicateAuthorizationHeader(
  req: Pick<IncomingMessage, "headers"> & { rawHeaders?: readonly string[] },
): boolean {
  if (countRawHeader(req.rawHeaders, "authorization") > 1) return true;
  return Array.isArray(req.headers.authorization);
}

// ---------- Strict Allowlisted Test Runner Command Parsing & Execution ----------

const ALLOWED_TEST_COMMAND_PREFIXES = [
  "npm test",
  "npm run test",
  "pnpm test",
  "yarn test",
  "vitest",
  "npx vitest",
  "jest",
  "npx jest",
  "node --test",
  "pytest",
  "cargo test",
  "go test",
  "dotnet test",
] as const;

interface RunnerArgPolicy {
  readonly exactFlags: ReadonlySet<string>;
  readonly filterValueFlags: ReadonlySet<string>;
  readonly subcommands?: ReadonlySet<string>;
  readonly positionalKind: "path" | "filter";
  readonly allowGoEllipsis?: boolean;
}

const RUNNER_ARG_POLICIES: Readonly<Record<string, RunnerArgPolicy>> = {
  npm: {
    exactFlags: new Set(["--silent", "-s", "--verbose"]),
    filterValueFlags: new Set(),
    positionalKind: "path",
  },
  pnpm: {
    exactFlags: new Set(["--silent", "-s", "--verbose"]),
    filterValueFlags: new Set(),
    positionalKind: "path",
  },
  yarn: {
    exactFlags: new Set(["--silent", "-s", "--verbose"]),
    filterValueFlags: new Set(),
    positionalKind: "path",
  },
  vitest: {
    exactFlags: new Set(["--bail", "--silent", "--verbose", "--no-color", "--passWithNoTests", "--run"]),
    filterValueFlags: new Set(["-t", "--testNamePattern"]),
    subcommands: new Set(["run"]),
    positionalKind: "path",
  },
  jest: {
    exactFlags: new Set(["--bail", "--silent", "--verbose", "--no-color", "--passWithNoTests", "--runInBand", "--ci"]),
    filterValueFlags: new Set(["-t", "--testNamePattern"]),
    positionalKind: "path",
  },
  "node-test": {
    exactFlags: new Set(["--test-only", "--test-force-exit"]),
    filterValueFlags: new Set(["--test-name-pattern"]),
    positionalKind: "path",
  },
  pytest: {
    exactFlags: new Set([
      "-v",
      "--verbose",
      "-q",
      "--quiet",
      "-x",
      "--exitfirst",
      "-s",
      "--no-header",
      "--tb=short",
      "--tb=line",
      "--tb=no",
    ]),
    filterValueFlags: new Set(["-k"]),
    positionalKind: "path",
  },
  cargo: {
    exactFlags: new Set([
      "--",
      "--nocapture",
      "--no-fail-fast",
      "--quiet",
      "-q",
      "--verbose",
      "-v",
      "--lib",
      "--bins",
      "--tests",
      "--doc",
      "--all-targets",
      "--workspace",
    ]),
    filterValueFlags: new Set(["-p", "--package"]),
    positionalKind: "filter",
  },
  go: {
    exactFlags: new Set(["-v", "-race", "-count=1", "-failfast", "-short"]),
    filterValueFlags: new Set(["-run"]),
    positionalKind: "path",
    allowGoEllipsis: true,
  },
  dotnet: {
    exactFlags: new Set(["--no-build", "--no-restore", "--nologo", "--blame"]),
    filterValueFlags: new Set(["--filter"]),
    positionalKind: "path",
  },
};

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function hasForbiddenCommandChars(cmd: string): boolean {
  if (hasControlChars(cmd)) return true;
  return /[;&|`$<>(){}\\]/.test(cmd);
}

export function isAllowedIdeTestCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed || trimmed.length > 200 || hasForbiddenCommandChars(trimmed)) return false;
  return ALLOWED_TEST_COMMAND_PREFIXES.some(
    (prefix) => trimmed === prefix || trimmed.startsWith(`${prefix} `),
  );
}

/** Splits simple whitespace-separated tokens without allowing quotes/shell syntax. */
function tokenizeSafeCommand(cmd: string): string[] {
  const trimmed = cmd.trim();
  if (!trimmed || /['"]/.test(trimmed)) {
    throw new Error("Refused quoted or empty test command; pass structured target/filter instead.");
  }
  return trimmed.split(/\s+/).filter(Boolean);
}

function assertSafeFilterValue(value: string, label = "test filter"): string {
  const trimmed = value.trim();
  if (
    !trimmed ||
    trimmed.length > 200 ||
    trimmed.startsWith("-") ||
    hasForbiddenCommandChars(trimmed) ||
    /['"]/.test(trimmed) ||
    isAbsolute(trimmed) ||
    /(?:^|[/\\])\.\.(?:$|[/\\])/.test(trimmed)
  ) {
    throw new Error(`Refused unsafe ${label}.`);
  }
  return trimmed;
}

function hasLeadingDashSegment(rel: string): boolean {
  if (rel.startsWith("-")) return true;
  return rel.split("/").some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("-"));
}

/**
 * Validates and canonicalizes a workspace-relative test target, always returning a `./`-prefixed
 * relative path (or `./...` / `./<dir>/...` for Go packages when `allowGoEllipsis` is enabled).
 * Rejects any target whose raw, percent-decoded, lexical-relative, or canonical-relative form
 * is empty, `.`, `..`, escapes the workspace, contains control/forbidden chars, or starts with `-`.
 */
export function sanitizeWorkspaceTestTarget(
  rawTarget: string,
  workspaceDir: string,
  options: { allowGoEllipsis?: boolean; forbidWhitespace?: boolean } = {},
): string {
  if (typeof rawTarget !== "string") {
    throw new Error("Refused invalid test target.");
  }
  if (rawTarget.includes("\0") || hasControlChars(rawTarget)) {
    throw new Error("Refused test target with control characters.");
  }
  const trimmed = rawTarget.trim();
  if (
    !trimmed ||
    trimmed.length > 260 ||
    hasForbiddenCommandChars(trimmed) ||
    /['"]/.test(trimmed)
  ) {
    throw new Error("Refused test target with unsafe characters.");
  }

  // Reject percent-encoded leading dashes / traversal tricks (e.g. %2d, ./%2d, %2e%2e).
  const pctDecoded = safePercentDecode(trimmed);
  if (pctDecoded !== trimmed) {
    const pctSlash = pctDecoded.replace(/\\/g, "/");
    if (
      pctDecoded.includes("\0") ||
      hasControlChars(pctDecoded) ||
      hasForbiddenCommandChars(pctDecoded) ||
      /['"]/.test(pctDecoded) ||
      pctSlash.startsWith("-") ||
      pctSlash.replace(/^(?:\.\/)+/, "").startsWith("-") ||
      /(?:^|\/)(?:\.\.|-)/.test(pctSlash)
    ) {
      throw new Error("Refused unsafe percent-encoded test target.");
    }
  }

  const decoded = decodeFileUriInput(trimmed).trim();
  if (
    !decoded ||
    decoded.includes("\0") ||
    hasControlChars(decoded) ||
    hasForbiddenCommandChars(decoded) ||
    /['"]/.test(decoded)
  ) {
    throw new Error("Refused test target with unsafe characters.");
  }

  let goEllipsis = false;
  let candidate = decoded;
  if (options.allowGoEllipsis && (decoded === "./..." || decoded.endsWith("/..."))) {
    if (decoded === "./...") {
      return "./...";
    }
    goEllipsis = true;
    candidate = decoded.slice(0, -4);
    if (!candidate || candidate === ".") {
      return "./...";
    }
  }

  const slashCandidate = candidate.replace(/\\/g, "/");
  if (
    slashCandidate === "." ||
    slashCandidate === ".." ||
    slashCandidate.startsWith("-") ||
    slashCandidate.replace(/^(?:\.\/)+/, "").startsWith("-")
  ) {
    throw new Error(`Refused unsafe test target "${trimmed.slice(0, 60)}".`);
  }

  if (!isPathInsideWorkspace(candidate, workspaceDir)) {
    throw new Error("Refused test target outside the workspace.");
  }

  const wsResolved = resolve(decodeFileUriInput(workspaceDir));
  const wsCanon = resolveCanonicalPathSync(wsResolved);
  if (wsCanon.loop) {
    throw new Error("Refused workspace path with a symbolic link loop.");
  }
  const targetResolved = resolve(wsResolved, candidate);
  const rawJoined = isAbsolute(candidate) ? candidate : join(wsResolved, candidate);
  const targetCanon = resolveCanonicalPathSync(rawJoined);
  if (targetCanon.loop) {
    throw new Error("Refused test target with a symbolic link loop.");
  }

  const lexRel = relative(wsResolved, targetResolved)
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/(?<!\/)\/+$/, "");
  const canonRel = relative(wsCanon.path, targetCanon.path)
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/(?<!\/)\/+$/, "");

  for (const rel of [lexRel, canonRel]) {
    if (
      !rel ||
      rel === "." ||
      rel === ".." ||
      rel.startsWith("../") ||
      isAbsolute(rel) ||
      rel.includes("\0") ||
      hasControlChars(rel) ||
      hasForbiddenCommandChars(rel) ||
      /['"]/.test(rel) ||
      (options.forbidWhitespace && /\s/.test(rel)) ||
      hasLeadingDashSegment(rel)
    ) {
      throw new Error(`Refused unsafe or leading-dash test target "${trimmed.slice(0, 60)}".`);
    }
  }

  return goEllipsis ? `./${canonRel}/...` : `./${canonRel}`;
}

interface ValidatedRunnerArgs {
  flags: string[];
  targets: string[];
  filters: string[];
  hasSubcommand: boolean;
}

function validateRunnerArgs(
  runner: string,
  extra: readonly string[],
  workspaceDir: string,
): ValidatedRunnerArgs {
  const policy = RUNNER_ARG_POLICIES[runner];
  if (!policy) {
    throw new Error(`Refused unknown test runner "${runner}".`);
  }
  const flags: string[] = [];
  const targets: string[] = [];
  const filters: string[] = [];
  let hasSubcommand = false;

  for (let i = 0; i < extra.length; i += 1) {
    const arg = extra[i] ?? "";
    if (!arg || arg.length > 200 || hasForbiddenCommandChars(arg) || /['"]/.test(arg)) {
      throw new Error(`Refused unsafe test argument "${arg.slice(0, 40)}".`);
    }
    if (i === 0 && policy.subcommands?.has(arg)) {
      hasSubcommand = true;
      flags.push(arg);
      continue;
    }
    if (arg.startsWith("-")) {
      if (policy.exactFlags.has(arg)) {
        flags.push(arg);
        continue;
      }
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flag = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (!policy.filterValueFlags.has(flag)) {
          throw new Error(`Refused disallowed test runner flag "${flag}".`);
        }
        const safeVal = assertSafeFilterValue(val, `value for flag "${flag}"`);
        flags.push(`${flag}=${safeVal}`);
        continue;
      }
      if (policy.filterValueFlags.has(arg)) {
        const next = extra[i + 1];
        if (next === undefined) {
          throw new Error(`Missing value for test runner flag "${arg}".`);
        }
        const safeVal = assertSafeFilterValue(next, `value for flag "${arg}"`);
        flags.push(arg, safeVal);
        i += 1;
        continue;
      }
      throw new Error(`Refused disallowed test runner flag "${arg}".`);
    }

    if (policy.positionalKind === "filter") {
      if (arg.includes("/") || arg.includes("\\")) {
        throw new Error(`Refused path-like filter argument "${arg}".`);
      }
      filters.push(assertSafeFilterValue(arg, "test filter"));
    } else {
      const sanitizedTarget = sanitizeWorkspaceTestTarget(arg, workspaceDir, {
        forbidWhitespace: true,
        ...(policy.allowGoEllipsis ? { allowGoEllipsis: true } : {}),
      });
      if (/\s/.test(sanitizedTarget)) {
        throw new Error(`Refused test target with whitespace in command argument: "${arg.slice(0, 40)}".`);
      }
      targets.push(sanitizedTarget);
    }
  }
  return { flags, targets, filters, hasSubcommand };
}

export interface ResolvedTestInvocation {
  runner: string;
  program: string;
  args: string[];
  displayCommand: string;
  jsonReporter?: "vitest" | "jest";
  /**
   * Extra per-child environment overrides injected strictly into the single spawned child
   * process (e.g. `ELECTRON_RUN_AS_NODE=1` ONLY when running under Electron without `node` on `PATH`).
   */
  envOverrides?: Readonly<Record<string, string>>;
}

export interface NodeTestRuntimeLookup {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  execPath?: string;
  isElectron?: boolean;
}

/**
 * Resolves an executable program name on `PATH` (checking file type and execute permission on POSIX).
 * Returns the absolute executable path when found, or `null` if unavailable on `PATH`.
 */
export function resolveProgramOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathKey = Object.keys(env).find((k) =>
    platform === "win32" ? k.toLowerCase() === "path" : k === "PATH",
  );
  const rawPath = (pathKey ? env[pathKey] : undefined) ?? "";
  if (!rawPath.trim()) return null;

  const sep = platform === "win32" ? ";" : ":";
  const dirs = rawPath
    .split(sep)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  const candidates =
    platform === "win32"
      ? (() => {
          const extKey = Object.keys(env).find((k) => k.toLowerCase() === "pathext");
          const rawExts = (extKey ? env[extKey] : undefined)?.trim() || ".EXE;.CMD;.BAT";
          const exts = rawExts
            .split(";")
            .map((e) => e.trim())
            .filter(Boolean);
          const list: string[] = [];
          for (const ext of exts) {
            list.push(`${name}${ext.toLowerCase()}`);
          }
          if (!list.includes(`${name}.exe`)) list.unshift(`${name}.exe`);
          return [...new Set(list)];
        })()
      : [name];

  for (const dir of dirs) {
    for (const bin of candidates) {
      const full = join(dir, bin);
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        if (platform !== "win32") {
          accessSync(full, fsConstants.X_OK);
        }
        return full;
      } catch {
        // not executable / not present
      }
    }
  }
  return null;
}

/**
 * Resolves the `node` binary for `node --test` without ever launching the Electron GUI binary.
 * Prefers a real `node` executable resolved on `PATH`. Only if `node` is absent from `PATH`
 * does it fall back to `process.execPath`, and when running under Electron it attaches
 * `ELECTRON_RUN_AS_NODE=1` exclusively to that single child process's environment.
 */
export function resolveNodeTestProgram(
  runtime: NodeTestRuntimeLookup = {},
): { program: string; envOverrides?: Readonly<Record<string, string>> } {
  const env = runtime.env ?? process.env;
  const platform = runtime.platform ?? process.platform;
  const onPath = resolveProgramOnPath("node", env, platform);
  if (onPath) {
    return { program: onPath };
  }
  const execPath = runtime.execPath ?? process.execPath;
  const isElectron =
    runtime.isElectron ?? Boolean((process.versions as Record<string, string | undefined>)["electron"]);
  if (isElectron) {
    return {
      program: execPath,
      envOverrides: { ELECTRON_RUN_AS_NODE: "1" },
    };
  }
  return { program: execPath };
}

function localBinPath(workspaceDir: string, name: string): string | null {
  const binName = process.platform === "win32" ? `${name}.cmd` : name;
  const candidate = join(workspaceDir, "node_modules", ".bin", binName);
  return existsSync(candidate) ? candidate : null;
}

function detectWorkspaceTestRunner(
  workspaceDir: string,
  target?: string,
  filter?: string,
  runtime?: NodeTestRuntimeLookup,
): ResolvedTestInvocation | null {
  const pkgPath = join(workspaceDir, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
      const deps = {
        ...((pkg["dependencies"] as Record<string, unknown> | undefined) ?? {}),
        ...((pkg["devDependencies"] as Record<string, unknown> | undefined) ?? {}),
      };
      const scripts = (pkg["scripts"] as Record<string, unknown> | undefined) ?? {};
      const testScript = typeof scripts["test"] === "string" ? scripts["test"].trim() : "";

      if ("vitest" in deps || /\bvitest\b/.test(testScript)) {
        const local = localBinPath(workspaceDir, "vitest");
        const program = local ?? "npx";
        const args = local ? ["run"] : ["--no-install", "vitest", "run"];
        if (target) args.push(target);
        if (filter) args.push("-t", filter);
        return {
          runner: "vitest",
          program,
          args,
          displayCommand: `vitest run${target ? ` ${target}` : ""}${filter ? ` -t ${filter}` : ""}`,
        };
      }
      if ("jest" in deps || /\bjest\b/.test(testScript)) {
        const local = localBinPath(workspaceDir, "jest");
        const program = local ?? "npx";
        const args = local ? [] : ["--no-install", "jest"];
        if (target) args.push(target);
        if (filter) args.push("-t", filter);
        return {
          runner: "jest",
          program,
          args,
          displayCommand: `jest${target ? ` ${target}` : ""}${filter ? ` -t ${filter}` : ""}`,
        };
      }
      if (/\bnode\s+--test\b/.test(testScript)) {
        const args = ["--test"];
        if (filter) args.push(`--test-name-pattern=${filter}`);
        if (target) args.push("--", target);
        const nodeRuntime = resolveNodeTestProgram(runtime);
        return {
          runner: "node-test",
          program: nodeRuntime.program,
          args,
          displayCommand: `node ${args.join(" ")}`,
          ...(nodeRuntime.envOverrides ? { envOverrides: nodeRuntime.envOverrides } : {}),
        };
      }
      if (testScript && !/Error:\s*no test specified/i.test(testScript)) {
        const args = ["test"];
        if (target || filter) {
          args.push("--");
          if (target) args.push(target);
          if (filter) args.push(filter);
        }
        return {
          runner: "npm",
          program: process.platform === "win32" ? "npm.cmd" : "npm",
          args,
          displayCommand: `npm ${args.join(" ")}`,
        };
      }
    } catch {
      // fall through to other detectors
    }
  }

  if (existsSync(join(workspaceDir, "Cargo.toml"))) {
    const args = ["test"];
    if (filter) args.push("--", filter);
    return {
      runner: "cargo",
      program: "cargo",
      args,
      displayCommand: `cargo ${args.join(" ")}`,
    };
  }
  if (existsSync(join(workspaceDir, "go.mod"))) {
    const args = ["test", "-v"];
    if (filter) args.push("-run", filter);
    args.push(target ?? "./...");
    return {
      runner: "go",
      program: "go",
      args,
      displayCommand: `go ${args.join(" ")}`,
    };
  }
  if (
    existsSync(join(workspaceDir, "pytest.ini")) ||
    existsSync(join(workspaceDir, "pyproject.toml"))
  ) {
    const args: string[] = [];
    if (filter) args.push("-k", filter);
    if (target) args.push("--", target);
    return {
      runner: "pytest",
      program: "pytest",
      args,
      displayCommand: `pytest${args.length ? ` ${args.join(" ")}` : ""}`,
    };
  }
  if (target && /\.(?:[cm]?js|ts)$/.test(target)) {
    const args = ["--test"];
    if (filter) args.push(`--test-name-pattern=${filter}`);
    args.push("--", target);
    const nodeRuntime = resolveNodeTestProgram(runtime);
    return {
      runner: "node-test",
      program: nodeRuntime.program,
      args,
      displayCommand: `node ${args.join(" ")}`,
      ...(nodeRuntime.envOverrides ? { envOverrides: nodeRuntime.envOverrides } : {}),
    };
  }
  return null;
}

export function resolveSafeTestInvocation(
  workspaceDir: string,
  options: { command?: string; target?: string; filter?: string; runtime?: NodeTestRuntimeLookup },
): ResolvedTestInvocation | null {
  if (typeof options.command === "string" && hasControlChars(options.command)) {
    throw new Error("Refused disallowed test runner command with control characters.");
  }
  const rawCommand = typeof options.command === "string" ? options.command.trim() : "";
  const isGoCommand = rawCommand === "go test" || rawCommand.startsWith("go test ");

  let cleanTarget: string | undefined;
  if (typeof options.target === "string" && (options.target.trim() || hasControlChars(options.target))) {
    cleanTarget = sanitizeWorkspaceTestTarget(options.target, workspaceDir, {
      ...(isGoCommand || (!rawCommand && existsSync(join(workspaceDir, "go.mod")))
        ? { allowGoEllipsis: true }
        : {}),
    });
  }

  let cleanFilter: string | undefined;
  if (typeof options.filter === "string" && (options.filter.trim() || hasControlChars(options.filter))) {
    if (hasControlChars(options.filter)) {
      throw new Error("Refused unsafe test filter.");
    }
    cleanFilter = assertSafeFilterValue(options.filter, "test filter");
  }

  if (!rawCommand) {
    return detectWorkspaceTestRunner(workspaceDir, cleanTarget, cleanFilter, options.runtime);
  }
  if (!isAllowedIdeTestCommand(rawCommand)) {
    throw new Error("Refused disallowed test runner command or shell metacharacters.");
  }

  const tokens = tokenizeSafeCommand(rawCommand);
  const head = tokens[0] ?? "";
  const second = tokens[1] ?? "";

  if (head === "npm" && (second === "test" || (second === "run" && tokens[2] === "test"))) {
    const baseLen = second === "run" ? 3 : 2;
    const extra = tokens.slice(baseLen);
    const validated = validateRunnerArgs("npm", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = [...tokens.slice(1, baseLen), ...validated.flags];
    if (allTargets.length > 0 || cleanFilter) {
      args.push("--", ...allTargets);
      if (cleanFilter) args.push(cleanFilter);
    }
    return {
      runner: "npm",
      program: process.platform === "win32" ? "npm.cmd" : "npm",
      args,
      displayCommand: `npm ${args.join(" ")}`,
    };
  }

  if ((head === "pnpm" || head === "yarn") && second === "test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs(head, extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["test", ...validated.flags, ...allTargets];
    if (cleanFilter) args.push(cleanFilter);
    return {
      runner: head,
      program: process.platform === "win32" ? `${head}.cmd` : head,
      args,
      displayCommand: `${head} ${args.join(" ")}`,
    };
  }

  if (head === "vitest" || (head === "npx" && second === "vitest")) {
    const extra = tokens.slice(head === "npx" ? 2 : 1);
    const validated = validateRunnerArgs("vitest", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const local = localBinPath(workspaceDir, "vitest");
    const vitestArgs = [...(validated.hasSubcommand ? [] : ["run"]), ...validated.flags];
    if (cleanFilter) vitestArgs.push("-t", cleanFilter);
    vitestArgs.push(...allTargets);
    return {
      runner: "vitest",
      program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
      args: local ? vitestArgs : ["--no-install", "vitest", ...vitestArgs],
      displayCommand: `vitest ${vitestArgs.join(" ")}`,
    };
  }

  if (head === "jest" || (head === "npx" && second === "jest")) {
    const extra = tokens.slice(head === "npx" ? 2 : 1);
    const validated = validateRunnerArgs("jest", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const local = localBinPath(workspaceDir, "jest");
    const jestArgs = [...validated.flags];
    if (cleanFilter) jestArgs.push("-t", cleanFilter);
    jestArgs.push(...allTargets);
    return {
      runner: "jest",
      program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
      args: local ? jestArgs : ["--no-install", "jest", ...jestArgs],
      displayCommand: `jest ${jestArgs.join(" ")}`,
    };
  }

  if (head === "node" && second === "--test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs("node-test", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["--test", ...validated.flags];
    if (cleanFilter) args.push(`--test-name-pattern=${cleanFilter}`);
    if (allTargets.length > 0) args.push("--", ...allTargets);
    const nodeRuntime = resolveNodeTestProgram(options.runtime);
    return {
      runner: "node-test",
      program: nodeRuntime.program,
      args,
      displayCommand: `node ${args.join(" ")}`,
      ...(nodeRuntime.envOverrides ? { envOverrides: nodeRuntime.envOverrides } : {}),
    };
  }

  if (head === "pytest") {
    const extra = tokens.slice(1);
    const validated = validateRunnerArgs("pytest", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = [...validated.flags];
    if (cleanFilter) args.push("-k", cleanFilter);
    if (allTargets.length > 0) args.push("--", ...allTargets);
    return {
      runner: "pytest",
      program: "pytest",
      args,
      displayCommand: `pytest${args.length ? ` ${args.join(" ")}` : ""}`,
    };
  }

  if (head === "cargo" && second === "test") {
    const extra = tokens.slice(2);
    validateRunnerArgs("cargo", extra, workspaceDir);
    const args = ["test", ...extra];
    if (cleanFilter) {
      if (!args.includes("--")) args.push("--");
      args.push(cleanFilter);
    }
    return {
      runner: "cargo",
      program: "cargo",
      args,
      displayCommand: `cargo ${args.join(" ")}`,
    };
  }

  if (head === "go" && second === "test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs("go", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["test", ...validated.flags];
    if (cleanFilter) args.push("-run", cleanFilter);
    args.push(...allTargets);
    return {
      runner: "go",
      program: "go",
      args,
      displayCommand: `go ${args.join(" ")}`,
    };
  }

  if (head === "dotnet" && second === "test") {
    const extra = tokens.slice(2);
    const validated = validateRunnerArgs("dotnet", extra, workspaceDir);
    const allTargets = [...validated.targets, ...(cleanTarget ? [cleanTarget] : [])];
    const args = ["test", ...validated.flags];
    if (cleanFilter) args.push("--filter", cleanFilter);
    args.push(...allTargets);
    return {
      runner: "dotnet",
      program: "dotnet",
      args,
      displayCommand: `dotnet ${args.join(" ")}`,
    };
  }

  throw new Error("Refused disallowed test runner command.");
}

// ---------- Approval Preview & Minimal Sanitized Test Environment ----------

export const HOST_TEST_EXECUTION_NOTICE =
  "Executes repository test code directly on the host outside the plugin sandbox (with a minimal sanitized environment).";

export interface IdeTestCommandPreview {
  ok: boolean;
  workspace: string;
  runner?: string;
  program?: string;
  args?: string[];
  argv?: string[];
  command: string;
  error?: string;
  hostExecutionNotice: string;
}

/**
 * Resolves the exact runner command, argv, and canonical workspace for an approval prompt
 * before running `code.run_tests`. Never throws so approval UI can always render cleanly.
 */
export function previewTestCommand(
  workspaceDir: string,
  options: { command?: string; target?: string; filter?: string; runtime?: NodeTestRuntimeLookup } = {},
): IdeTestCommandPreview {
  const fallbackCmd =
    typeof options.command === "string" && options.command.trim()
      ? options.command.trim()
      : "(auto-detect workspace test runner)";
  let canonWorkspace: string;
  try {
    canonWorkspace = canonicalizeWorkspaceDir(workspaceDir);
  } catch (err) {
    return {
      ok: false,
      workspace: workspaceDir,
      command: fallbackCmd,
      error: err instanceof Error ? err.message : String(err),
      hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
    };
  }
  try {
    const invocation = resolveSafeTestInvocation(canonWorkspace, options);
    if (!invocation) {
      return {
        ok: false,
        workspace: canonWorkspace,
        command: fallbackCmd,
        error: "No supported test runner was detected in the workspace.",
        hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
      };
    }
    return {
      ok: true,
      workspace: canonWorkspace,
      runner: invocation.runner,
      program: invocation.program,
      args: [...invocation.args],
      argv: [invocation.program, ...invocation.args],
      command: invocation.displayCommand,
      hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
    };
  } catch (err) {
    return {
      ok: false,
      workspace: canonWorkspace,
      command: fallbackCmd,
      error: err instanceof Error ? err.message : String(err),
      hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
    };
  }
}

export function isCodeRunTestsToolName(toolName: string): boolean {
  return (
    toolName === "plugin:code.run_tests" ||
    toolName === "plugin:coding-companion:plugin:code.run_tests" ||
    toolName === "plugin:coding-companion:code.run_tests"
  );
}

export interface ExtractedCodeRunTestsArgs {
  command?: string;
  target?: string;
  filter?: string;
  conflictError?: string;
}

/**
 * Extracts `command`, `target`, and `filter` from `plugin:code.run_tests` tool input using the
 * exact same unwrapping rules as `plugins/coding-companion/index.ts`, failing closed with
 * `conflictError` whenever top-level fields are mixed with a nested `args` object (preventing
 * approval-prompt spoofing).
 */
export function extractCodeRunTestsArgs(input: unknown): ExtractedCodeRunTestsArgs {
  const rec = (typeof input === "object" && input !== null && !Array.isArray(input)
    ? input
    : {}) as Record<string, unknown>;
  const hasArgsProp = Object.prototype.hasOwnProperty.call(rec, "args") && rec["args"] !== undefined;
  const nestedArgs =
    typeof rec["args"] === "object" && rec["args"] !== null && !Array.isArray(rec["args"])
      ? (rec["args"] as Record<string, unknown>)
      : null;

  if (hasArgsProp && !nestedArgs) {
    return {
      conflictError: "Refused malformed run_tests input: nested args must be a plain object.",
    };
  }

  const conflictingTopKeys = Object.keys(rec).filter(
    (k) => k !== "tool" && k !== "args" && rec[k] !== undefined,
  );
  if (nestedArgs && conflictingTopKeys.length > 0) {
    return {
      conflictError:
        "Refused ambiguous run_tests arguments: cannot combine top-level fields with a nested args object.",
    };
  }

  const source = nestedArgs ?? rec;
  const readRaw = (key: string): string | undefined => {
    const val = source[key];
    if (typeof val !== "string") return undefined;
    if (hasControlChars(val)) return val;
    const trimmed = val.trim();
    return trimmed ? trimmed : undefined;
  };
  const command = readRaw("command");
  const target = readRaw("target");
  const filter = readRaw("filter");
  return {
    ...(command !== undefined ? { command } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(filter !== undefined ? { filter } : {}),
  };
}

export function describeCodeRunTestsRequest(
  input: unknown,
  workspaceDir?: string,
): {
  title: string;
  detail: string;
  rawCommand: string;
  note: string;
  preview: IdeTestCommandPreview;
} {
  const extracted = extractCodeRunTestsArgs(input);
  const ws = workspaceDir?.trim() || process.cwd();
  const preview: IdeTestCommandPreview = extracted.conflictError
    ? {
        ok: false,
        workspace: ws,
        command: "(refused: ambiguous arguments)",
        error: extracted.conflictError,
        hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
      }
    : previewTestCommand(ws, {
        ...(extracted.command !== undefined ? { command: extracted.command } : {}),
        ...(extracted.target !== undefined ? { target: extracted.target } : {}),
        ...(extracted.filter !== undefined ? { filter: extracted.filter } : {}),
      });
  const detailLines = [preview.command, `Workspace: ${preview.workspace}`];
  if (preview.argv && preview.argv.length > 0) {
    detailLines.push(`Argv: ${JSON.stringify(preview.argv)}`);
  }
  const note = preview.error
    ? `${preview.hostExecutionNotice}\nWarning: ${preview.error}`
    : preview.hostExecutionNotice;
  return {
    title: "Run repository tests on this computer?",
    detail: detailLines.join("\n"),
    rawCommand: preview.command,
    note,
    preview,
  };
}

const ALLOWED_TEST_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TERM",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "NODE_ENV",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOMODCACHE",
  "GOCACHE",
  "VIRTUAL_ENV",
  "DOTNET_ROOT",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
]);
const SAFE_LOCALE_ENV_RE = /^LC_[A-Z0-9_]+$/;

/**
 * Builds a minimal, strict-allowlist environment for spawned host test runners so secrets
 * (`ASTRA_*`, `*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `NODE_OPTIONS`, `LD_PRELOAD`,
 * `DYLD_*`, etc.) are never leaked into repository test code.
 */
export function buildSanitizedTestEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ALLOWED_TEST_ENV_KEYS.has(upper) || SAFE_LOCALE_ENV_RE.test(key)) {
      out[key] = value;
    }
  }
  out["CI"] = "true";
  out["NO_COLOR"] = "1";
  out["FORCE_COLOR"] = "0";
  return out;
}

// ---------- Structured Test Output Parser ----------

function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}

export function parseTestRunOutput(
  runner: string,
  stdout: string,
  stderr: string,
  exitCode: number,
): {
  passed: number;
  failed: number;
  skipped: number;
  failures: IdeTestFailure[];
  summary: string;
} {
  const combined = stripAnsi(`${stdout}\n${stderr}`).trim();
  const failures: IdeTestFailure[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  // 1. Try JSON payload (Vitest --reporter=json or Jest --json)
  const trimmedOut = stdout.trim();
  if (trimmedOut.startsWith("{") && trimmedOut.endsWith("}")) {
    try {
      const json = JSON.parse(trimmedOut) as Record<string, unknown>;
      if (typeof json["numPassedTests"] === "number" || typeof json["numFailedTests"] === "number") {
        passed = Number(json["numPassedTests"] ?? 0);
        failed = Number(json["numFailedTests"] ?? 0);
        skipped = Number(json["numPendingTests"] ?? json["numTodoTests"] ?? 0);
        const testResults = Array.isArray(json["testResults"]) ? json["testResults"] : [];
        for (const suite of testResults) {
          if (!suite || typeof suite !== "object") continue;
          const s = suite as Record<string, unknown>;
          const file = typeof s["name"] === "string" ? s["name"] : undefined;
          const assertions = Array.isArray(s["assertionResults"]) ? s["assertionResults"] : [];
          for (const a of assertions) {
            if (!a || typeof a !== "object") continue;
            const rec = a as Record<string, unknown>;
            if (rec["status"] === "failed") {
              const msgs = Array.isArray(rec["failureMessages"])
                ? rec["failureMessages"].map(String).join("\n")
                : "Test failed";
              failures.push({
                name: String(rec["fullName"] ?? rec["title"] ?? "unnamed test"),
                ...(file ? { file } : {}),
                message: msgs.slice(0, 800),
              });
            }
          }
        }
        return {
          passed,
          failed,
          skipped,
          failures: failures.slice(0, 50),
          summary: `${runner}: ${passed} passed, ${failed} failed, ${skipped} skipped (exit ${exitCode})`,
        };
      }
    } catch {
      // fall back to text parsing
    }
  }

  // 2. Vitest / Jest summary lines
  const vitestTestsLine = /^\s*Tests\s+(.+)$/im.exec(combined);
  if (vitestTestsLine?.[1]) {
    const line = vitestTestsLine[1];
    const f = /(\d+)\s+failed/i.exec(line);
    const p = /(\d+)\s+passed/i.exec(line);
    const s = /(\d+)\s+(?:skipped|todo)/i.exec(line);
    if (f?.[1]) failed = Number.parseInt(f[1], 10);
    if (p?.[1]) passed = Number.parseInt(p[1], 10);
    if (s?.[1]) skipped = Number.parseInt(s[1], 10);
  }

  // 3. Node built-in test runner (`node --test` spec & TAP)
  if (passed === 0 && failed === 0 && skipped === 0) {
    const nodePass = /^[ℹ#]\s*pass\s+(\d+)\s*$/im.exec(combined);
    const nodeFail = /^[ℹ#]\s*fail\s+(\d+)\s*$/im.exec(combined);
    const nodeSkip = /^[ℹ#]\s*skipped\s+(\d+)\s*$/im.exec(combined);
    if (nodePass?.[1] || nodeFail?.[1] || nodeSkip?.[1]) {
      passed = nodePass?.[1] ? Number.parseInt(nodePass[1], 10) : 0;
      failed = nodeFail?.[1] ? Number.parseInt(nodeFail[1], 10) : 0;
      skipped = nodeSkip?.[1] ? Number.parseInt(nodeSkip[1], 10) : 0;
    }
  }

  // 4. Pytest summary line (`=== 1 failed, 2 passed, 1 skipped in 0.12s ===`)
  if (passed === 0 && failed === 0 && skipped === 0) {
    const pytestSummary = /={2,}\s*(.+?)\s+in\s+[0-9.]+s\s*={2,}/i.exec(combined);
    if (pytestSummary?.[1]) {
      const seg = pytestSummary[1];
      const f = /(\d+)\s+failed/i.exec(seg);
      const p = /(\d+)\s+passed/i.exec(seg);
      const s = /(\d+)\s+skipped/i.exec(seg);
      if (f?.[1]) failed = Number.parseInt(f[1], 10);
      if (p?.[1]) passed = Number.parseInt(p[1], 10);
      if (s?.[1]) skipped = Number.parseInt(s[1], 10);
    }
  }

  // 5. Cargo test summary (`test result: ok. 3 passed; 0 failed; 0 ignored;`)
  if (passed === 0 && failed === 0 && skipped === 0) {
    for (const m of combined.matchAll(
      /test result:\s+\w+\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored/gi,
    )) {
      passed += Number.parseInt(m[1] ?? "0", 10);
      failed += Number.parseInt(m[2] ?? "0", 10);
      skipped += Number.parseInt(m[3] ?? "0", 10);
    }
  }

  // 6. Go test (`--- PASS:` / `--- FAIL:` / `--- SKIP:`)
  if (passed === 0 && failed === 0 && skipped === 0) {
    const goPasses = combined.match(/^---\s+PASS:/gm)?.length ?? 0;
    const goFails = combined.match(/^---\s+FAIL:/gm)?.length ?? 0;
    const goSkips = combined.match(/^---\s+SKIP:/gm)?.length ?? 0;
    if (goPasses + goFails + goSkips > 0) {
      passed = goPasses;
      failed = goFails;
      skipped = goSkips;
    }
  }

  // Extract failure details from lines
  const lines = combined.split(/\r?\n/);
  const nodeFailingSectionIdx = lines.findIndex((l) => /^\s*✖\s+failing tests:\s*$/i.test(l));
  if (nodeFailingSectionIdx !== -1) {
    let pendingFile: string | undefined;
    let pendingLine: number | undefined;
    for (let i = nodeFailingSectionIdx + 1; i < lines.length && failures.length < 50; i += 1) {
      const line = lines[i] ?? "";
      const locMatch = /^test at\s+(.+):(\d+):(\d+)\s*$/i.exec(line.trim());
      if (locMatch?.[1] && locMatch[2]) {
        pendingFile = locMatch[1].trim();
        pendingLine = Number.parseInt(locMatch[2], 10);
        continue;
      }
      const failHeader = /^\s*✖\s+(.+)$/.exec(line);
      if (failHeader?.[1]) {
        const name = failHeader[1].replace(/\s*\([0-9.]+m?s\)\s*$/, "").trim();
        const detailLines: string[] = [];
        for (let j = i + 1; j < Math.min(lines.length, i + 10); j += 1) {
          const d = (lines[j] ?? "").trim();
          if (/^(?:test at\s+|✖\s+)/.test(d)) break;
          if (!d || d.startsWith("at ")) continue;
          detailLines.push(d);
          if (detailLines.length >= 3) break;
        }
        failures.push({
          name,
          ...(pendingFile ? { file: pendingFile } : {}),
          ...(pendingLine !== undefined ? { line: pendingLine } : {}),
          message: detailLines.join(" | ").slice(0, 600) || name,
        });
        pendingFile = undefined;
        pendingLine = undefined;
      }
    }
  }

  for (let i = 0; i < lines.length && failures.length < 50 && nodeFailingSectionIdx === -1; i += 1) {
    const line = lines[i] ?? "";
    const vitestFail = /^\s*(?:FAIL|×|✕|✖)\s+(.+)$/.exec(line);
    if (
      vitestFail?.[1] &&
      !/^\d+\s+failed/i.test(vitestFail[1]) &&
      !/^failing tests:?$/i.test(vitestFail[1].trim())
    ) {
      const name = vitestFail[1].trim();
      const next = (lines[i + 1] ?? "").trim();
      const next2 = (lines[i + 2] ?? "").trim();
      const detail = [next, next2].filter(Boolean).join(" | ").slice(0, 600);
      failures.push({ name, message: detail || name });
      continue;
    }
    const pytestFail = /^FAILED\s+(\S+)(?:\s+-\s+(.*))?$/.exec(line);
    if (pytestFail?.[1]) {
      failures.push({
        name: pytestFail[1],
        message: (pytestFail[2] ?? "Test failed").slice(0, 600),
      });
      continue;
    }
    const tapFail = /^not ok\s+\d+\s+-\s+(.+)$/.exec(line);
    if (tapFail?.[1]) {
      const next = (lines[i + 1] ?? "").trim();
      failures.push({
        name: tapFail[1].trim(),
        message: next ? next.slice(0, 600) : tapFail[1].trim(),
      });
      continue;
    }
    const goFail = /^---\s+FAIL:\s+(\S+)/.exec(line);
    if (goFail?.[1]) {
      failures.push({ name: goFail[1], message: line.trim() });
    }
  }

  if (exitCode !== 0 && failures.length === 0 && combined) {
    const tail = lines.slice(-6).join("\n").slice(0, 600);
    failures.push({ name: runner, message: tail || `Exited with status ${exitCode}` });
  }

  const summary =
    passed + failed + skipped > 0
      ? `${runner}: ${passed} passed, ${failed} failed, ${skipped} skipped (exit ${exitCode})`
      : `${runner}: exited with status ${exitCode}`;

  return { passed, failed, skipped, failures, summary };
}

const TASKKILL_WAIT_MS = 5_000;
const POSIX_KILL_GRACE_MS = 400;
const POST_SIGKILL_SETTLE_MS = 300;

function stopWindowsTree(child: ChildProcess): Promise<void> {
  const stopChildOnly = (): void => {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  };
  if (child.pid === undefined) {
    stopChildOnly();
    return Promise.resolve();
  }
  let taskkillPath: string;
  try {
    taskkillPath = windowsSystemProgram("taskkill.exe", process.env);
  } catch {
    stopChildOnly();
    return Promise.resolve();
  }
  return new Promise<void>((resolveStop) => {
    const bound = setTimeout(() => {
      stopChildOnly();
      resolveStop();
    }, TASKKILL_WAIT_MS);
    bound.unref();
    const done = (): void => {
      clearTimeout(bound);
      resolveStop();
    };
    let killer: ChildProcess;
    try {
      killer = spawn(taskkillPath, ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
    } catch {
      stopChildOnly();
      done();
      return;
    }
    killer.once("error", () => {
      stopChildOnly();
      done();
    });
    killer.once("close", done);
    killer.unref();
  });
}

export async function runDirectWorkspaceTests(
  query: IdeRunTestsQuery,
): Promise<IdeTestRunResult> {
  const canonWorkspace = canonicalizeWorkspaceDir(query.workspace);
  const invocation = resolveSafeTestInvocation(canonWorkspace, {
    ...(query.command ? { command: query.command } : {}),
    ...(query.target ? { target: query.target } : {}),
    ...(query.filter ? { filter: query.filter } : {}),
  });
  if (!invocation) {
    return {
      ok: false,
      runner: "none",
      exitCode: -1,
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      failures: [],
      output: "",
      summary: "No supported test runner was detected in the workspace.",
      via: "direct",
    };
  }

  const timeoutMs = Math.max(
    MIN_TEST_TIMEOUT_MS,
    Math.min(MAX_TEST_TIMEOUT_MS, Math.round(query.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS)),
  );
  if (query.signal?.aborted) {
    return {
      ok: false,
      runner: invocation.runner,
      exitCode: -1,
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      failures: [],
      output: "",
      summary: `${invocation.runner}: cancelled`,
      via: "direct",
      cancelled: true,
      command: invocation.displayCommand,
    };
  }
  const started = Date.now();
  const useProcessGroup = process.platform !== "win32";

  return new Promise<IdeTestRunResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let terminating = false;
    let killTimer: NodeJS.Timeout | undefined;
    let hardSettleTimer: NodeJS.Timeout | undefined;

    const childEnv = invocation.envOverrides
      ? { ...buildSanitizedTestEnv(), ...invocation.envOverrides }
      : buildSanitizedTestEnv();

    const child = spawn(invocation.program, invocation.args, {
      cwd: canonWorkspace,
      shell: false,
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
      env: childEnv,
    });

    const append = (cur: string, chunk: Buffer): string => {
      if (cur.length >= MAX_TEST_OUTPUT_CHARS * 2) return cur;
      return cur + chunk.toString("utf8");
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = append(stdout, chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });

    const destroyStreams = (): void => {
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
    };

    const killPosixGroup = (sig: NodeJS.Signals): void => {
      if (child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall back to direct child signal if process group already gone or unavailable.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // already gone
      }
    };

    const terminateTree = (): void => {
      if (terminating || settled) return;
      terminating = true;

      if (process.platform === "win32") {
        void stopWindowsTree(child).finally(() => {
          destroyStreams();
          if (!settled) {
            hardSettleTimer = setTimeout(() => {
              destroyStreams();
              finish(-1);
            }, POST_SIGKILL_SETTLE_MS);
            hardSettleTimer.unref();
          }
        });
        return;
      }

      killPosixGroup("SIGTERM");
      killTimer = setTimeout(() => {
        if (settled) return;
        killPosixGroup("SIGKILL");
        hardSettleTimer = setTimeout(() => {
          destroyStreams();
          finish(-1);
        }, POST_SIGKILL_SETTLE_MS);
        hardSettleTimer.unref();
      }, POSIX_KILL_GRACE_MS);
      killTimer.unref();
    };

    const onAbort = (): void => {
      cancelled = true;
      terminateTree();
    };
    if (query.signal) {
      if (query.signal.aborted) {
        onAbort();
      } else {
        query.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const timer = setTimeout(() => {
      timedOut = true;
      terminateTree();
    }, timeoutMs);
    timer.unref();

    const isPosixGroupAlive = (): boolean => {
      if (!useProcessGroup || child.pid === undefined) return false;
      try {
        process.kill(-child.pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code !== "ESRCH";
      }
    };

    const ensurePosixGroupDead = (): Promise<void> => {
      if (!useProcessGroup || child.pid === undefined || !isPosixGroupAlive()) {
        return Promise.resolve();
      }
      killPosixGroup("SIGKILL");
      return new Promise<void>((resolveDead) => {
        const deadline = Date.now() + POST_SIGKILL_SETTLE_MS;
        const poll = (): void => {
          if (!isPosixGroupAlive() || Date.now() >= deadline) {
            resolveDead();
            return;
          }
          const t = setTimeout(poll, 20);
          t.unref();
        };
        const t = setTimeout(poll, 15);
        t.unref();
      });
    };

    const finish = (exitCode: number, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (hardSettleTimer) clearTimeout(hardSettleTimer);
      query.signal?.removeEventListener("abort", onAbort);
      destroyStreams();

      const finalize = (): void => {
        const durationMs = Math.max(0, Date.now() - started);
        const rawOutput = withoutSecrets(
          stripAnsi([stdout, stderr, spawnError].filter(Boolean).join("\n")).trim(),
        ).slice(0, MAX_TEST_OUTPUT_CHARS);
        const parsed = parseTestRunOutput(invocation.runner, stdout, stderr, exitCode);
        const failures = parsed.failures.map((f) => ({
          ...f,
          message: withoutSecrets(f.message),
        }));
        const summary = cancelled
          ? `${invocation.runner}: cancelled`
          : timedOut
            ? `${invocation.runner}: timed out after ${timeoutMs}ms`
            : spawnError
              ? `${invocation.runner}: failed to launch (${withoutSecrets(spawnError)})`
              : withoutSecrets(parsed.summary);
        resolvePromise({
          ok: !cancelled && !timedOut && !spawnError && exitCode === 0 && parsed.failed === 0,
          runner: invocation.runner,
          exitCode,
          passed: parsed.passed,
          failed: parsed.failed,
          skipped: parsed.skipped,
          durationMs,
          failures,
          output: rawOutput,
          summary,
          via: "direct",
          ...(timedOut ? { timedOut: true } : {}),
          ...(cancelled ? { cancelled: true } : {}),
          command: invocation.displayCommand,
        });
      };

      if (terminating && useProcessGroup) {
        void ensurePosixGroupDead().finally(finalize);
      } else {
        finalize();
      }
    };

    child.on("error", (err) => finish(-1, err.message));
    child.on("close", (code) => finish(typeof code === "number" ? code : -1));
  });
}

// ---------- RFC 6455 Minimal Zero-Dependency WebSocket Framing ----------

function encodeWsFrame(payload: Buffer, opcode = 0x1): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

interface DecodedWsFrame {
  fin: boolean;
  opcode: number;
  masked: boolean;
  data: Buffer;
}

function decodeWsFrames(
  buf: Buffer,
  maxBytes = MAX_WS_FRAME_BYTES,
): { frames: DecodedWsFrame[]; rest: Buffer; protocolError?: string } {
  const frames: DecodedWsFrame[] = [];
  let offset = 0;

  while (buf.length - offset >= 2) {
    const b0 = buf[offset] ?? 0;
    const b1 = buf[offset + 1] ?? 0;
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = offset + 2;

    if (payloadLen === 126) {
      if (buf.length < pos + 2) break;
      payloadLen = buf.readUInt16BE(pos);
      pos += 2;
    } else if (payloadLen === 127) {
      if (buf.length < pos + 8) break;
      const bigLen = buf.readBigUInt64BE(pos);
      if (bigLen > BigInt(maxBytes)) {
        return { frames, rest: Buffer.alloc(0), protocolError: "Frame exceeds maximum size." };
      }
      payloadLen = Number(bigLen);
      pos += 8;
    }

    if (payloadLen > maxBytes) {
      return { frames, rest: Buffer.alloc(0), protocolError: "Frame exceeds maximum size." };
    }

    const maskLen = masked ? 4 : 0;
    if (buf.length < pos + maskLen + payloadLen) break;

    const mask = masked ? buf.subarray(pos, pos + 4) : null;
    pos += maskLen;

    const data = Buffer.from(buf.subarray(pos, pos + payloadLen));
    if (mask) {
      for (let i = 0; i < data.length; i += 1) {
        data[i] = (data[i] ?? 0) ^ (mask[i % 4] ?? 0);
      }
    }
    frames.push({ fin, opcode, masked, data });
    offset = pos + payloadLen;
  }

  return { frames, rest: buf.subarray(offset) };
}

// ---------- Connected IDE Session ----------

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface IdeClientSession {
  sessionId: string;
  socket: Socket;
  clientId: string;
  ide: string;
  ideVersion?: string;
  extensionVersion?: string;
  protocolVersion: number;
  workspaces: string[];
  /**
   * Every folder the IDE says it has open, unfiltered by the allowed roots. Her presence reads it
   * (through `listPresenceClients()`) to pick the window she goes to, and `openLocation` reads it
   * (its local entries, below) only to choose which session opens a file that an approved build
   * root already permits (G30). That request carries only the file's path, line and column. These
   * folders grant nothing by themselves: never use them for a permission, a tool's workspace, a
   * context answer or a log line.
   */
  presenceWorkspaces: string[];
  /**
   * The entries of `presenceWorkspaces` the IDE named as local paths, not through a remote URI:
   * only these may pick the session for a build-root file (G30). A remote window never does.
   */
  localPresenceWorkspaces: string[];
  capabilities: Set<string>;
  connectedAt: string;
  lastSeenAt: string;
  diagnosticsByFile: Map<string, IdeDiagnostic[]>;
  lastCursor: IdeCursorContext | null;
  pendingRpc: Map<string, PendingRpc>;
  sendJson: (payload: Record<string, unknown>) => void;
  close: () => void;
}

/** The file half as `openLocation` uses it: also the canonical workspace its query named. */
type OpenFileHalf = OpenCheck<{ file: string; workspace: string | undefined }>;

/**
 * Where an IDE's reply to `ide/openLocation` may point: inside one of the session's permission
 * workspaces, as always; or, on a build-root pick (G30), inside one of the build roots that
 * permit the file and inside one of that session's local presence folders.
 */
type ReplyBounds =
  { workspaces: readonly string[] } | { buildRoots: readonly string[]; folders: readonly string[] };

/** The session half as `openLocation` uses it: the session and its reply bounds, or a no. */
type OpenSessionHalf =
  | { ok: true; session: IdeClientSession; replyBounds: ReplyBounds }
  | { ok: false; refused: true; reason: string }
  | { ok: false; refused: false; source: "ide" | "none"; clientId?: string; reason: string };

function replyStaysInside(file: string, bounds: ReplyBounds): boolean {
  if ("workspaces" in bounds) {
    return bounds.workspaces.some((ws) => isPathInsideWorkspace(file, ws));
  }
  return (
    bounds.buildRoots.some((root) => isPathInsideWorkspace(file, root)) &&
    bounds.folders.some((folder) => isPathInsideWorkspace(file, folder))
  );
}

// ---------- Diagnostic / Cursor Normalization ----------

function normalizeSeverity(raw: unknown): IdeDiagnosticSeverity {
  if (raw === "error" || raw === 0 || raw === 1) return "error";
  if (raw === "warning" || raw === 2) return "warning";
  if (raw === "hint" || raw === 4) return "hint";
  return "info";
}

function normalizeDiagnostic(
  raw: unknown,
  remoteMapper?: (uri: string) => string | undefined,
): IdeDiagnostic | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  let fileRaw =
    typeof r["file"] === "string"
      ? r["file"].trim()
      : typeof r["uri"] === "string"
        ? isVscodeRemoteUri(r["uri"])
          ? r["uri"].trim()
          : decodeFileUriInput(r["uri"]).trim()
        : "";
  if (isVscodeRemoteUri(fileRaw)) {
    const mapped = remoteMapper?.(fileRaw);
    if (!mapped) return null;
    fileRaw = mapped;
  }
  const message = typeof r["message"] === "string" ? r["message"].trim() : "";
  if (!fileRaw || fileRaw.length > MAX_DIAGNOSTIC_FILE_PATH_CHARS || !message) return null;
  const line = typeof r["line"] === "number" && Number.isFinite(r["line"]) ? Math.max(1, Math.round(r["line"])) : 1;
  const column = typeof r["column"] === "number" && Number.isFinite(r["column"]) ? Math.max(1, Math.round(r["column"])) : 1;
  const endLine = typeof r["endLine"] === "number" && Number.isFinite(r["endLine"]) ? Math.max(line, Math.round(r["endLine"])) : line;
  const endColumn = typeof r["endColumn"] === "number" && Number.isFinite(r["endColumn"]) ? Math.max(1, Math.round(r["endColumn"])) : column;
  const uri =
    typeof r["uri"] === "string" && r["uri"].length <= MAX_DIAGNOSTIC_URI_CHARS
      ? r["uri"]
      : undefined;
  const source =
    typeof r["source"] === "string" && r["source"].trim()
      ? withoutSecrets(r["source"].trim()).slice(0, MAX_DIAGNOSTIC_SOURCE_CHARS)
      : undefined;
  const code =
    typeof r["code"] === "string" && r["code"].trim()
      ? withoutSecrets(r["code"].trim()).slice(0, MAX_DIAGNOSTIC_CODE_CHARS)
      : typeof r["code"] === "number" && Number.isFinite(r["code"])
        ? r["code"]
        : undefined;
  const diag: IdeDiagnostic = {
    file: fileRaw,
    line,
    column,
    endLine,
    endColumn,
    severity: normalizeSeverity(r["severity"]),
    message: withoutSecrets(message).slice(0, MAX_DIAGNOSTIC_MESSAGE_CHARS),
    ...(uri !== undefined ? { uri } : {}),
    ...(source !== undefined ? { source } : {}),
    ...(code !== undefined ? { code } : {}),
  };
  return diag;
}

function normalizeRange(raw: unknown): IdeRange | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r["startLine"] !== "number") return null;
  return {
    startLine: Math.max(1, Math.round(r["startLine"])),
    startColumn: Math.max(1, Math.round(Number(r["startColumn"] ?? 1))),
    endLine: Math.max(1, Math.round(Number(r["endLine"] ?? r["startLine"]))),
    endColumn: Math.max(1, Math.round(Number(r["endColumn"] ?? 1))),
  };
}

function normalizeSymbol(raw: unknown): IdeSymbolInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const name = typeof r["name"] === "string" ? r["name"].trim() : "";
  const kind = typeof r["kind"] === "string" ? r["kind"].trim() : "";
  const range = normalizeRange(r["range"]);
  if (!name || !kind || !range) return null;
  const selectionRange = normalizeRange(r["selectionRange"]);
  return {
    name: name.slice(0, 200),
    kind: kind.slice(0, 60),
    ...(typeof r["detail"] === "string" && r["detail"] ? { detail: withoutSecrets(r["detail"]).slice(0, 400) } : {}),
    ...(typeof r["containerName"] === "string" && r["containerName"]
      ? { containerName: r["containerName"].slice(0, 200) }
      : {}),
    range,
    ...(selectionRange ? { selectionRange } : {}),
  };
}

function normalizeCursorContext(
  raw: unknown,
  remoteMapper?: (uri: string) => string | undefined,
): IdeCursorContext | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  let file = typeof r["file"] === "string" ? r["file"].trim() : "";
  if (!file && typeof r["uri"] === "string" && isVscodeRemoteUri(r["uri"])) {
    file = r["uri"].trim();
  }
  if (isVscodeRemoteUri(file)) {
    const mapped = remoteMapper?.(file);
    if (!mapped) return null;
    file = mapped;
  }
  if (!file) return null;
  const line = typeof r["line"] === "number" && Number.isFinite(r["line"]) ? Math.max(1, Math.round(r["line"])) : 1;
  const column = typeof r["column"] === "number" && Number.isFinite(r["column"]) ? Math.max(1, Math.round(r["column"])) : 1;
  const hover = Array.isArray(r["hover"])
    ? r["hover"]
        .filter((h): h is string => typeof h === "string" && h.trim().length > 0)
        .map((h) => withoutSecrets(h).slice(0, 2000))
        .slice(0, 10)
    : undefined;
  const definitions = Array.isArray(r["definitions"])
    ? r["definitions"]
        .map((d): IdeLocation | null => {
          if (!d || typeof d !== "object") return null;
          const loc = d as Record<string, unknown>;
          if (typeof loc["file"] !== "string" || !loc["file"]) return null;
          let defFile = loc["file"].trim();
          if (isVscodeRemoteUri(defFile)) {
            const mapped = remoteMapper?.(defFile);
            if (!mapped) return null;
            defFile = mapped;
          }
          return {
            file: defFile,
            line: Math.max(1, Math.round(Number(loc["line"] ?? 1))),
            column: Math.max(1, Math.round(Number(loc["column"] ?? 1))),
            ...(typeof loc["endLine"] === "number" ? { endLine: Math.max(1, Math.round(loc["endLine"])) } : {}),
            ...(typeof loc["endColumn"] === "number" ? { endColumn: Math.max(1, Math.round(loc["endColumn"])) } : {}),
          };
        })
        .filter((d): d is IdeLocation => d !== null)
        .slice(0, 20)
    : undefined;

  return {
    file,
    ...(typeof r["uri"] === "string" ? { uri: r["uri"] } : {}),
    languageId: typeof r["languageId"] === "string" ? r["languageId"].slice(0, 64) : "plaintext",
    line,
    column,
    lineText: typeof r["lineText"] === "string" ? withoutSecrets(r["lineText"]).slice(0, 1000) : "",
    selection: typeof r["selection"] === "string" ? withoutSecrets(r["selection"]).slice(0, 4000) : "",
    ...(typeof r["word"] === "string" && r["word"] ? { word: r["word"].slice(0, 200) } : {}),
    symbol: normalizeSymbol(r["symbol"]),
    ...(r["enclosingSymbol"] !== undefined
      ? { enclosingSymbol: normalizeSymbol(r["enclosingSymbol"]) }
      : {}),
    ...(hover && hover.length > 0 ? { hover } : {}),
    ...(definitions && definitions.length > 0 ? { definitions } : {}),
    ...(typeof r["active"] === "boolean" ? { active: r["active"] } : {}),
  };
}

// ---------- Desktop IDE Bridge Server ----------

export class IdeBridgeServer {
  private readonly requestedPort: number;
  private readonly token: string;
  private readonly stateFilePath: string | null;
  private readonly rpcTimeoutMs: number;
  private readonly allowedWorkspacesSource: readonly string[] | (() => readonly string[]);
  private readonly remoteWorkspaceMapSource:
    | readonly RemoteWorkspaceMapping[]
    | (() => readonly RemoteWorkspaceMapping[]);
  private readonly allowConnectedIdeWorkspaces: boolean;
  private readonly maxSessions: number;
  private readonly maxDiagnosticFilesPerSession: number;
  private readonly maxDiagnosticsPerFile: number;
  private readonly maxTotalDiagnosticsPerSession: number;
  private readonly onTokenReadyCallback: ((event: IdeBridgeTokenReadyEvent) => void) | undefined;
  private readonly onStopCallback: (() => void) | undefined;
  private server: Server | null = null;
  private boundPort = 0;
  private startedAt = "";
  private readonly sessions = new Map<string, IdeClientSession>();
  private readonly diagnosticsListeners = new Set<(diagnostics: readonly IdeDiagnostic[]) => void>();
  private readonly clientsListeners = new Set<() => void>();
  private activeTestRun: { runId: string; controller: AbortController } | null = null;
  private rpcSeq = 0;

  constructor(options: IdeBridgeServerOptions = {}) {
    this.requestedPort = options.port ?? 0;
    this.token = options.token?.trim() || randomBytes(32).toString("hex");
    this.stateFilePath =
      options.stateFilePath === undefined ? defaultIdeBridgeStatePath() : options.stateFilePath;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.allowedWorkspacesSource = options.allowedWorkspaces ?? [];
    this.remoteWorkspaceMapSource = options.remoteWorkspaceMap ?? [];
    this.allowConnectedIdeWorkspaces = options.allowConnectedIdeWorkspaces ?? false;
    this.maxSessions = Math.max(
      1,
      Math.trunc(options.maxSessions ?? DEFAULT_MAX_BRIDGE_SESSIONS),
    );
    this.maxDiagnosticFilesPerSession = Math.max(
      1,
      Math.trunc(options.maxDiagnosticFilesPerSession ?? MAX_DIAGNOSTIC_FILES_PER_SESSION),
    );
    this.maxDiagnosticsPerFile = Math.max(
      1,
      Math.trunc(options.maxDiagnosticsPerFile ?? MAX_DIAGNOSTICS_PER_FILE),
    );
    this.maxTotalDiagnosticsPerSession = Math.max(
      1,
      Math.trunc(options.maxTotalDiagnosticsPerSession ?? MAX_TOTAL_DIAGNOSTICS_PER_SESSION),
    );
    this.onTokenReadyCallback = options.onTokenReady;
    this.onStopCallback = options.onStop;
  }

  private configuredAllowedWorkspaceEntries(): readonly string[] {
    return typeof this.allowedWorkspacesSource === "function"
      ? this.allowedWorkspacesSource()
      : this.allowedWorkspacesSource;
  }

  private getConfiguredAllowedWorkspaces(): string[] {
    const raw = this.configuredAllowedWorkspaceEntries();
    const out = new Set<string>();
    for (const item of raw) {
      if (typeof item !== "string" || !item.trim()) continue;
      try {
        out.add(canonicalizeWorkspaceDir(item));
      } catch {
        // Skip non-existent or invalid configured roots; fail closed if none remain.
      }
    }
    return [...out];
  }

  /**
   * Returns all canonical workspace root paths currently permitted by this bridge:
   * explicitly configured `allowedWorkspaces`, or (ONLY when `allowedWorkspaces` is empty AND
   * `allowConnectedIdeWorkspaces` is explicitly enabled) workspace folders opened in actively
   * connected IDE sessions. A connected IDE can never widen a non-empty `allowedWorkspaces` list.
   */
  getAllowedWorkspaces(): string[] {
    return this.allowedWorkspacesFrom(this.getConfiguredAllowedWorkspaces());
  }

  /** `getAllowedWorkspaces()` looked up with fs.promises, for the file half of `openLocation`. */
  private async allowedWorkspacesAsync(): Promise<string[]> {
    return this.allowedWorkspacesFrom(
      await canonicalFoldersAsync(this.configuredAllowedWorkspaceEntries()),
    );
  }

  private allowedWorkspacesFrom(configured: string[]): string[] {
    if (configured.length > 0) {
      return configured;
    }
    if (this.allowConnectedIdeWorkspaces) {
      return this.listWorkspaces();
    }
    return [];
  }

  /** Read-only summary of cached diagnostics per connected session (for bounds verification). */
  getDiagnosticsCacheStats(): Array<{ sessionId: string; files: number; totalDiagnostics: number }> {
    return [...this.sessions.values()].map((s) => {
      let totalDiagnostics = 0;
      for (const list of s.diagnosticsByFile.values()) {
        totalDiagnostics += list.length;
      }
      return {
        sessionId: s.sessionId,
        files: s.diagnosticsByFile.size,
        totalDiagnostics,
      };
    });
  }

  private assertWorkspaceAllowed(canonWorkspace: string): void {
    const allowed = this.getAllowedWorkspaces();
    if (allowed.length === 0) {
      throw new Error(
        "Refused workspace request: no approved or connected IDE workspace is configured.",
      );
    }
    if (!allowed.some((root) => isPathInsideWorkspace(canonWorkspace, root))) {
      throw new Error(
        `Refused workspace outside allowed workspace roots: "${canonWorkspace}".`,
      );
    }
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return this.boundPort > 0 ? `http://127.0.0.1:${this.boundPort}` : "";
  }

  get bearerToken(): string {
    return this.token;
  }

  get discoveryPath(): string | null {
    return this.stateFilePath;
  }

  /**
   * Returns a `ConfigRedactionSource`-compatible slice so `supportBundle.ts` ALWAYS redacts
   * this server's ephemeral session bearer token and loopback endpoint.
   */
  getRedactionConfig(): IdeBridgeRedactionConfig {
    return {
      ideBridge: {
        token: this.token,
        bearerToken: this.token,
        ...(this.url ? { endpoint: this.url } : {}),
      },
    };
  }

  private getRemoteWorkspaceMap(): readonly RemoteWorkspaceMapping[] {
    const raw =
      typeof this.remoteWorkspaceMapSource === "function"
        ? this.remoteWorkspaceMapSource()
        : this.remoteWorkspaceMapSource;
    return Array.isArray(raw) ? raw : [];
  }

  private mapRemoteUriForServer(rawUri: string): string | undefined {
    const configured = this.getConfiguredAllowedWorkspaces();
    // Fail closed when no allowedWorkspaces AND connected IDE workspaces are disabled.
    if (configured.length === 0 && !this.allowConnectedIdeWorkspaces) {
      return undefined;
    }
    return mapRemoteWorkspaceUri(
      rawUri,
      this.getRemoteWorkspaceMap(),
      configured.length > 0 ? configured : undefined,
    );
  }

  /**
   * Returns a live workspace-contained context snapshot across connected IDE sessions
   * (clients, approved workspaces, most-recent allowed cursor, and cached diagnostics).
   */
  getContext(query: { workspace?: string } = {}): IdeBridgeContextSnapshot {
    let scopeRoots: string[] | null = null;
    if (typeof query.workspace === "string" && query.workspace.trim()) {
      const rawWs = query.workspace.trim();
      const mapped = isVscodeRemoteUri(rawWs) ? this.mapRemoteUriForServer(rawWs) : rawWs;
      if (!mapped) {
        return { clients: this.listClients(), workspaces: this.listWorkspaces(), cursor: null, diagnostics: [] };
      }
      const canonWs = canonicalizeWorkspaceDir(mapped);
      this.assertWorkspaceAllowed(canonWs);
      scopeRoots = [canonWs];
    }

    const permitted = this.getAllowedWorkspaces();
    const isAllowed = (filePath: string): boolean => {
      const roots = scopeRoots ?? permitted;
      return roots.length > 0 && roots.some((root) => isPathInsideWorkspace(filePath, root));
    };

    const orderedSessions = [...this.sessions.values()].sort((a, b) =>
      b.lastSeenAt.localeCompare(a.lastSeenAt),
    );

    let cursor: IdeCursorContext | null = null;
    for (const s of orderedSessions) {
      if (s.lastCursor && isAllowed(s.lastCursor.file)) {
        cursor = { ...s.lastCursor };
        break;
      }
    }

    const diagnostics: IdeDiagnostic[] = [];
    for (const s of orderedSessions) {
      for (const list of s.diagnosticsByFile.values()) {
        for (const diag of list) {
          if (isAllowed(diag.file)) {
            diagnostics.push({ ...diag });
          }
        }
      }
    }

    return {
      clients: this.listClients(),
      workspaces: this.listWorkspaces(),
      cursor,
      diagnostics,
    };
  }

  /** Returns all cached diagnostics currently pushed by connected IDE sessions. */
  getCachedDiagnostics(): IdeDiagnostic[] {
    const out: IdeDiagnostic[] = [];
    for (const session of this.sessions.values()) {
      for (const list of session.diagnosticsByFile.values()) {
        for (const diag of list) {
          out.push({ ...diag });
        }
      }
    }
    return out;
  }

  /** Subscribes to live diagnostic push updates from connected IDE sessions (for `EditorLspBridge`). */
  onDiagnosticsChanged(listener: (diagnostics: readonly IdeDiagnostic[]) => void): () => void {
    this.diagnosticsListeners.add(listener);
    return () => {
      this.diagnosticsListeners.delete(listener);
    };
  }

  private emitDiagnosticsSnapshot(): void {
    if (this.diagnosticsListeners.size === 0) return;
    const snapshot = this.getCachedDiagnostics();
    for (const listener of this.diagnosticsListeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate listener failures so IDE sessions are never disrupted.
      }
    }
  }

  /**
   * Subscribes to IDE sessions coming, changing their folders and going: whatever "can open"
   * (`openSessionFor`) answered may have changed.
   */
  onClientsChanged(listener: () => void): () => void {
    this.clientsListeners.add(listener);
    return () => {
      this.clientsListeners.delete(listener);
    };
  }

  private emitClientsChanged(): void {
    for (const listener of this.clientsListeners) {
      try {
        listener();
      } catch {
        // Isolate listener failures so IDE sessions are never disrupted.
      }
    }
  }

  isRunning(): boolean {
    return this.server !== null && this.boundPort > 0;
  }

  listClients(): IdeConnectedClientView[] {
    return [...this.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      clientId: s.clientId,
      ide: s.ide,
      ...(s.ideVersion ? { ideVersion: s.ideVersion } : {}),
      ...(s.extensionVersion ? { extensionVersion: s.extensionVersion } : {}),
      protocolVersion: s.protocolVersion,
      workspaces: [...s.workspaces],
      capabilities: [...s.capabilities],
      connectedAt: s.connectedAt,
      lastSeenAt: s.lastSeenAt,
    }));
  }

  /**
   * Which IDE has which folders open. Her presence reads it to pick the window she goes to, and
   * `openLocation` reads it only to choose which session opens a file that an approved build root
   * already permits (G30). That request carries only the file's path, line and column. These
   * folders grant nothing by themselves: never use them for a permission, a tool's workspace, a
   * context answer or a log line. They are not filtered by the allowed roots.
   */
  listPresenceClients(): IdePresenceClientView[] {
    return [...this.sessions.values()].map((s) => ({
      ide: s.ide,
      workspaces: [...s.presenceWorkspaces],
      lastSeenAt: s.lastSeenAt,
    }));
  }

  listWorkspaces(): string[] {
    const out = new Set<string>();
    for (const s of this.sessions.values()) {
      for (const ws of s.workspaces) out.add(ws);
    }
    return [...out];
  }

  async start(): Promise<IdeBridgeState> {
    if (this.server) {
      return {
        port: this.boundPort,
        token: this.token,
        pid: process.pid,
        protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
        host: "127.0.0.1",
        startedAt: this.startedAt,
      };
    }

    const server = createServer(buildHardenedHttpServerOptions(), (req, res) => {
      void this.handleHttpRequest(req, res);
    });
    applyHardenedHttpServerTimeouts(server);
    server.on("upgrade", (req, socket: Socket, head) => {
      this.handleWsUpgrade(req, socket, head);
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.requestedPort, "127.0.0.1", () => {
        server.removeListener("error", rejectListen);
        resolveListen();
      });
    });

    const addr = server.address() as AddressInfo | null;
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("IDE Bridge failed to bind a loopback TCP port.");
    }

    this.server = server;
    this.boundPort = addr.port;
    this.startedAt = new Date().toISOString();

    const state: IdeBridgeState = {
      port: this.boundPort,
      token: this.token,
      pid: process.pid,
      protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
      host: "127.0.0.1",
      startedAt: this.startedAt,
    };

    if (this.stateFilePath) {
      await this.writeStateFile(this.stateFilePath, state);
    }

    this.onTokenReadyCallback?.({
      token: this.token,
      endpoint: this.url,
      port: this.boundPort,
      stateFilePath: this.stateFilePath,
      redaction: this.getRedactionConfig(),
    });

    return state;
  }

  async stop(): Promise<void> {
    if (this.activeTestRun) {
      this.activeTestRun.controller.abort(new Error("IDE Bridge server stopping."));
    }
    for (const session of this.sessions.values()) {
      session.close();
    }
    this.sessions.clear();
    this.emitDiagnosticsSnapshot();

    const srv = this.server;
    this.server = null;
    const prevPort = this.boundPort;
    this.boundPort = 0;

    if (srv && prevPort > 0) {
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }

    if (this.stateFilePath) {
      await this.removeStateFileIfOwned(this.stateFilePath);
    }
    this.onStopCallback?.();
  }

  private async writeStateFile(statePath: string, state: IdeBridgeState): Promise<void> {
    if (isNetworkPath(statePath, "win32") || isNetworkPath(statePath)) {
      throw new Error("Refused IDE bridge discovery path targeting a network share.");
    }
    const dir = dirname(statePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const dirStat = await lstat(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error("Refused unsafe symlinked IDE bridge discovery directory.");
    }
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (dirStat.uid !== process.getuid()) {
        throw new Error("Refused IDE bridge discovery directory owned by another user.");
      }
      if ((dirStat.mode & 0o022) !== 0) {
        throw new Error("Refused group- or world-writable IDE bridge discovery directory.");
      }
    }
    const payload = `${JSON.stringify(state, null, 2)}\n`;
    await writeFileDurably(statePath, payload, 0o600);
  }

  private async removeStateFileIfOwned(statePath: string): Promise<void> {
    try {
      const existing = await readIdeBridgeState(statePath);
      if (existing && existing.pid === process.pid && existing.token === this.token) {
        await unlink(statePath);
      }
    } catch {
      // ignore already removed
    }
  }

  // ---------- Query API (usable directly in-process OR over HTTP) ----------

  private selectSession(workspace?: string, requiredCapability?: string): IdeClientSession | null {
    const candidates = [...this.sessions.values()].filter(
      (s) => !requiredCapability || s.capabilities.has(requiredCapability),
    );
    if (candidates.length === 0) return null;

    if (!workspace) {
      return candidates.sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))[0] ?? null;
    }

    const canonTarget = resolveCanonicalPathSync(resolve(decodeFileUriInput(workspace)));
    if (canonTarget.loop) return null;
    const normTarget = normalizeCompare(canonTarget.path);

    // 1. Exact workspace match
    const exact = candidates
      .filter((s) => s.workspaces.some((w) => normalizeCompare(w) === normTarget))
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    if (exact[0]) return exact[0];

    // 2. Client whose workspace contains requested path (or requested workspace contains client workspace)
    const containing = candidates
      .filter((s) =>
        s.workspaces.some((w) => {
          const nw = normalizeCompare(w);
          return isNormalizedInside(normTarget, nw) || isNormalizedInside(nw, normTarget);
        }),
      )
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt));
    return containing[0] ?? null;
  }

  private async callSessionRpc(
    session: IdeClientSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs = this.rpcTimeoutMs,
    options?: {
      signal?: AbortSignal;
      onCancel?: (rpcId: string) => void;
      cancelSettleMs?: number;
    },
  ): Promise<unknown> {
    const id = `rpc-${++this.rpcSeq}-${randomUUID().slice(0, 8)}`;
    const signal = options?.signal;
    if (signal?.aborted) {
      throw new Error(`IDE RPC "${method}" cancelled.`);
    }
    return new Promise<unknown>((resolveRpc, rejectRpc) => {
      let cancelSettleTimer: NodeJS.Timeout | undefined;
      let cancelSent = false;

      const cleanup = (): void => {
        clearTimeout(timer);
        if (cancelSettleTimer) clearTimeout(cancelSettleTimer);
        signal?.removeEventListener("abort", onAbort);
      };

      const finishResolve = (value: unknown): void => {
        cleanup();
        resolveRpc(value);
      };

      const finishReject = (err: Error): void => {
        cleanup();
        rejectRpc(err);
      };

      const sendCancelOnce = (): void => {
        if (cancelSent) return;
        cancelSent = true;
        try {
          options?.onCancel?.(id);
        } catch {
          // ignore cancel notification transport errors
        }
      };

      const onAbort = (): void => {
        sendCancelOnce();
        const settleMs = options?.cancelSettleMs ?? CANCEL_RPC_SETTLE_MS;
        if (settleMs <= 0) {
          session.pendingRpc.delete(id);
          finishReject(new Error(`IDE RPC "${method}" cancelled.`));
          return;
        }
        if (!cancelSettleTimer) {
          cancelSettleTimer = setTimeout(() => {
            session.pendingRpc.delete(id);
            finishReject(new Error(`IDE RPC "${method}" cancelled.`));
          }, settleMs);
          cancelSettleTimer.unref();
        }
      };

      const timer = setTimeout(() => {
        sendCancelOnce();
        session.pendingRpc.delete(id);
        finishReject(new Error(`IDE RPC "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref();

      signal?.addEventListener("abort", onAbort, { once: true });

      session.pendingRpc.set(id, { resolve: finishResolve, reject: finishReject, timer });
      try {
        session.sendJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        session.pendingRpc.delete(id);
        finishReject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async getDiagnostics(query: IdeDiagnosticsQuery = {}): Promise<IdeDiagnosticsResponse> {
    let canonWorkspace: string | undefined;
    if (typeof query.workspace === "string" && query.workspace.trim()) {
      const rawWs = query.workspace.trim();
      const resolvedWs = isVscodeRemoteUri(rawWs) ? this.mapRemoteUriForServer(rawWs) : rawWs;
      if (!resolvedWs) {
        throw new Error("Refused unmapped or unsafe remote workspace URI.");
      }
      canonWorkspace = canonicalizeWorkspaceDir(resolvedWs);
      this.assertWorkspaceAllowed(canonWorkspace);
    }

    let targetFileCanon: string | undefined;
    if (typeof query.file === "string" && query.file.trim()) {
      const rawFileInput = query.file.trim();
      const rawFile = isVscodeRemoteUri(rawFileInput)
        ? this.mapRemoteUriForServer(rawFileInput)
        : rawFileInput;
      if (!rawFile) {
        throw new Error("Refused unmapped or unsafe remote file URI.");
      }
      if (canonWorkspace) {
        if (!isPathInsideWorkspace(rawFile, canonWorkspace)) {
          throw new Error("Refused diagnostic inspection outside the workspace.");
        }
        const absFile = isAbsolute(decodeFileUriInput(rawFile))
          ? decodeFileUriInput(rawFile)
          : join(canonWorkspace, decodeFileUriInput(rawFile));
        const res = resolveCanonicalPathSync(resolve(absFile));
        if (res.loop) throw new Error("Refused diagnostic path with symlink loop.");
        targetFileCanon = res.path;
      } else {
        const decoded = decodeFileUriInput(rawFile);
        const res = resolveCanonicalPathSync(resolve(decoded));
        if (res.loop) throw new Error("Refused diagnostic path with symlink loop.");
        targetFileCanon = res.path;
      }
    }

    const session = this.selectSession(canonWorkspace, "diagnostics") ?? this.selectSession(canonWorkspace);
    if (!session) {
      return {
        ok: false,
        diagnostics: [],
        total: 0,
        errors: 0,
        warnings: 0,
        info: 0,
        hints: 0,
        source: "none",
        reason: canonWorkspace
          ? `No connected IDE session has workspace "${canonWorkspace}" open.`
          : "No IDE extension is currently connected to Astra's IDE Bridge.",
      };
    }

    const permittedRoots = this.getAllowedWorkspaces();
    const allowedRoots = canonWorkspace
      ? [canonWorkspace]
      : session.workspaces.filter((ws) =>
          permittedRoots.some((root) => isPathInsideWorkspace(ws, root)),
        );
    if (allowedRoots.length === 0) {
      return {
        ok: false,
        diagnostics: [],
        total: 0,
        errors: 0,
        warnings: 0,
        info: 0,
        hints: 0,
        source: "ide",
        clientId: session.clientId,
        reason: "Refused unscoped diagnostic inspection because the connected IDE has no approved open workspaces.",
      };
    }
    const isAllowedFile = (filePath: string): boolean =>
      allowedRoots.some((root) => isPathInsideWorkspace(filePath, root));
    if (targetFileCanon && !isAllowedFile(targetFileCanon)) {
      throw new Error("Refused diagnostic inspection outside the workspace.");
    }

    let rawList: unknown[] = [];
    if (session.capabilities.has("diagnostics")) {
      try {
        const rpcRes = (await this.callSessionRpc(session, "ide/getDiagnostics", {
          ...(canonWorkspace ? { workspace: canonWorkspace } : {}),
          ...(targetFileCanon ? { file: targetFileCanon } : {}),
          ...(query.severity ? { severity: query.severity } : {}),
        })) as Record<string, unknown> | null;
        if (rpcRes && Array.isArray(rpcRes["diagnostics"])) {
          rawList = rpcRes["diagnostics"];
        }
      } catch {
        rawList = [...session.diagnosticsByFile.values()].flat();
      }
    } else {
      rawList = [...session.diagnosticsByFile.values()].flat();
    }

    let items = rawList
      .map((item) => normalizeDiagnostic(item, (uri) => this.mapRemoteUriForServer(uri)))
      .filter((d): d is IdeDiagnostic => d !== null)
      .filter((d) => isAllowedFile(d.file));
    if (targetFileCanon) {
      const targetNorm = normalizeCompare(targetFileCanon);
      items = items.filter((d) => {
        const c = resolveCanonicalPathSync(resolve(d.file));
        return !c.loop && isNormalizedInside(normalizeCompare(c.path), targetNorm);
      });
    }
    if (query.severity) {
      items = items.filter((d) => d.severity === query.severity);
    }

    const errors = items.filter((d) => d.severity === "error").length;
    const warnings = items.filter((d) => d.severity === "warning").length;
    const info = items.filter((d) => d.severity === "info").length;
    const hints = items.filter((d) => d.severity === "hint").length;

    return {
      ok: true,
      diagnostics: items.slice(0, 200),
      total: items.length,
      errors,
      warnings,
      info,
      hints,
      source: "ide",
      clientId: session.clientId,
    };
  }

  async getCursorContext(query: IdeCursorQuery = {}): Promise<IdeCursorResponse> {
    let canonWorkspace: string | undefined;
    if (typeof query.workspace === "string" && query.workspace.trim()) {
      const rawWs = query.workspace.trim();
      const resolvedWs = isVscodeRemoteUri(rawWs) ? this.mapRemoteUriForServer(rawWs) : rawWs;
      if (!resolvedWs) {
        throw new Error("Refused unmapped or unsafe remote workspace URI.");
      }
      canonWorkspace = canonicalizeWorkspaceDir(resolvedWs);
      this.assertWorkspaceAllowed(canonWorkspace);
    }

    const session =
      this.selectSession(canonWorkspace, "cursorContext") ?? this.selectSession(canonWorkspace);
    if (!session) {
      return {
        ok: false,
        cursor: null,
        source: "none",
        reason: canonWorkspace
          ? `No connected IDE session has workspace "${canonWorkspace}" open.`
          : "No IDE extension is currently connected to Astra's IDE Bridge.",
      };
    }

    const permittedRoots = this.getAllowedWorkspaces();
    const allowedRoots = canonWorkspace
      ? [canonWorkspace]
      : session.workspaces.filter((ws) =>
          permittedRoots.some((root) => isPathInsideWorkspace(ws, root)),
        );
    if (allowedRoots.length === 0) {
      return {
        ok: false,
        cursor: null,
        source: "ide",
        clientId: session.clientId,
        reason: "Refused unscoped cursor context because the connected IDE has no approved open workspaces.",
      };
    }
    const isAllowedFile = (filePath: string): boolean =>
      allowedRoots.some((root) => isPathInsideWorkspace(filePath, root));

    let cursor: IdeCursorContext | null;
    if (session.capabilities.has("cursorContext")) {
      try {
        const rpcRes = (await this.callSessionRpc(session, "ide/getCursorContext", {
          ...(canonWorkspace ? { workspace: canonWorkspace } : {}),
          includeHover: query.includeHover ?? true,
          includeDefinitions: query.includeDefinitions ?? true,
        })) as Record<string, unknown> | null;
        cursor = normalizeCursorContext(rpcRes?.["cursor"] ?? null, (uri) =>
          this.mapRemoteUriForServer(uri),
        );
      } catch {
        cursor = session.lastCursor;
      }
    } else {
      cursor = session.lastCursor;
    }

    if (!cursor) {
      return {
        ok: true,
        cursor: null,
        source: "ide",
        clientId: session.clientId,
        reason: "No active text editor is open in the connected IDE.",
      };
    }

    if (!isAllowedFile(cursor.file)) {
      return {
        ok: false,
        cursor: null,
        source: "ide",
        clientId: session.clientId,
        reason: "Refused cursor context because the active editor file is outside the approved workspace.",
      };
    }

    if (cursor.definitions) {
      cursor = {
        ...cursor,
        definitions: cursor.definitions.filter((d) => isAllowedFile(d.file)),
      };
    }

    return {
      ok: true,
      cursor,
      source: "ide",
      clientId: session.clientId,
    };
  }

  /**
   * The file half of `openLocation`: the canonical regular file `file` names, inside the allowed
   * roots or one of `extraRoots` (approved build roots). The extra roots count for this check
   * only, never through `getAllowedWorkspaces()`. Every lookup of a local path goes through
   * fs.promises; a `vscode-remote://` name is still mapped through his remote map as before.
   */
  async checkOpenFile(
    file: string,
    extraRoots: readonly string[] = [],
  ): Promise<OpenCheck<{ file: string }>> {
    const checked = await this.openFileHalf({ file }, extraRoots);
    return checked.ok ? { ok: true, file: checked.file } : checked;
  }

  /**
   * The session half of `openLocation`: the connected IDE that would open `file` (canonical, as
   * `checkOpenFile` gives it) and advertises openLocation. It never asks whether the file exists
   * or what it is; today's rule, which comes first and unchanged, still resolves the paths it
   * compares as it always has. Only for a file under one of `extraRoots` may the build-root pick
   * (G30) name a session where today's rule finds none holding the file. `extraRoots` are
   * compared as given, with no lookup, so pass them canonical.
   */
  openSessionFor(
    file: string,
    extraRoots: readonly string[] = [],
  ): OpenCheck<{ clientId: string; ide: string }> {
    if (typeof file !== "string" || !isAbsolute(file)) {
      return { ok: false, refused: true, reason: "Refused invalid file path." };
    }
    const picked = this.openSessionHalf(file, extraRoots);
    return picked.ok
      ? { ok: true, clientId: picked.session.clientId, ide: picked.session.ide }
      : { ok: false, refused: picked.refused, reason: picked.reason };
  }

  async openLocation(
    query: IdeOpenLocationQuery,
    extraRoots: readonly string[] = [],
  ): Promise<IdeOpenLocationResponse> {
    const checked = await this.openFileHalf(query, extraRoots);
    if (!checked.ok) {
      if (checked.refused) throw new Error(checked.reason);
      return { ok: false, source: "none", reason: checked.reason };
    }
    const { file: targetFileCanon, workspace: canonWorkspace } = checked;

    const line =
      typeof query.line === "number" && Number.isFinite(query.line)
        ? Math.max(1, Math.round(query.line))
        : 1;
    const column =
      typeof query.column === "number" && Number.isFinite(query.column)
        ? Math.max(1, Math.round(query.column))
        : 1;

    const picked = this.openSessionHalf(targetFileCanon, extraRoots, canonWorkspace);
    if (!picked.ok) {
      if (picked.refused) throw new Error(picked.reason);
      return {
        ok: false,
        source: picked.source,
        ...(picked.clientId !== undefined ? { clientId: picked.clientId } : {}),
        reason: picked.reason,
      };
    }
    const { session, replyBounds } = picked;

    // A build-root pick (G30) sends only the file and its place: never a workspace.
    const rpcRes = (await this.callSessionRpc(session, "ide/openLocation", {
      ...(canonWorkspace && "workspaces" in replyBounds ? { workspace: canonWorkspace } : {}),
      file: targetFileCanon,
      line,
      column,
      preserveFocus: query.preserveFocus === true,
      preview: query.preview === true,
    })) as Record<string, unknown> | null;

    if (!rpcRes || rpcRes["ok"] !== true) {
      return {
        ok: false,
        source: "ide",
        clientId: session.clientId,
        reason:
          typeof rpcRes?.["reason"] === "string"
            ? withoutSecrets(rpcRes["reason"]).slice(0, 400)
            : "IDE extension refused or failed to open the location.",
      };
    }

    const openedFileInput = typeof rpcRes["file"] === "string" ? rpcRes["file"] : targetFileCanon;
    const openedFileRaw = isVscodeRemoteUri(openedFileInput)
      ? this.mapRemoteUriForServer(openedFileInput)
      : openedFileInput;
    if (!openedFileRaw || !replyStaysInside(openedFileRaw, replyBounds)) {
      throw new Error("Refused IDE response referencing a file outside the approved workspace.");
    }

    const openedLine =
      typeof rpcRes["line"] === "number" && Number.isFinite(rpcRes["line"])
        ? Math.max(1, Math.round(rpcRes["line"]))
        : line;
    const openedColumn =
      typeof rpcRes["column"] === "number" && Number.isFinite(rpcRes["column"])
        ? Math.max(1, Math.round(rpcRes["column"]))
        : column;

    return {
      ok: true,
      file: openedFileRaw,
      line: openedLine,
      column: openedColumn,
      source: "ide",
      clientId: session.clientId,
    };
  }

  /**
   * The file half, in the order `openLocation` has always checked: the path, a query's workspace
   * (kept on its sync checks; `checkOpenFile` never names one), the canonical path, the roots,
   * then the regular file. A no it used to throw is `refused: true`, with the same words.
   */
  private async openFileHalf(
    query: { file: unknown; workspace?: string | undefined },
    extraRoots: readonly string[],
  ): Promise<OpenFileHalf> {
    const refuse = (reason: string): OpenFileHalf => ({ ok: false, refused: true, reason });
    if (typeof query.file !== "string") {
      return refuse("Refused invalid file path.");
    }
    if (query.file.includes("\0") || hasControlChars(query.file)) {
      return refuse("Refused invalid or unsafe file path.");
    }
    const rawFile = query.file.trim();
    if (!rawFile || rawFile.length > MAX_DIAGNOSTIC_FILE_PATH_CHARS) {
      return refuse("Refused invalid or unsafe file path.");
    }

    let canonWorkspace: string | undefined;
    if (typeof query.workspace === "string" && query.workspace.trim()) {
      const rawWs = query.workspace.trim();
      const resolvedWs = isVscodeRemoteUri(rawWs) ? this.mapRemoteUriForServer(rawWs) : rawWs;
      if (!resolvedWs) {
        return refuse("Refused unmapped or unsafe remote workspace URI.");
      }
      try {
        canonWorkspace = canonicalizeWorkspaceDir(resolvedWs);
        this.assertWorkspaceAllowed(canonWorkspace);
      } catch (err) {
        return refuse(err instanceof Error ? err.message : String(err));
      }
    }

    const mappedRemoteFile = isVscodeRemoteUri(rawFile)
      ? this.mapRemoteUriForServer(rawFile)
      : rawFile;
    if (!mappedRemoteFile) {
      return refuse("Refused unmapped or unsafe remote file URI.");
    }
    if (canonWorkspace && !isPathInsideWorkspace(mappedRemoteFile, canonWorkspace)) {
      return refuse("Refused opening file outside the workspace.");
    }

    const decodedFile = decodeFileUriInput(mappedRemoteFile).trim();
    if (!decodedFile || decodedFile.includes("\0") || hasControlChars(decodedFile)) {
      return refuse("Refused invalid or unsafe file path.");
    }
    if (!isAbsolute(decodedFile) && !canonWorkspace) {
      return refuse("Refused relative file path without an approved workspace.");
    }

    const absFile = isAbsolute(decodedFile)
      ? decodedFile
      : join(canonWorkspace ?? "", decodedFile);
    const canonRes = await resolveCanonicalPath(resolve(absFile));
    if (canonRes.loop) {
      return refuse("Refused file path with symlink loop.");
    }
    const targetFileCanon = canonRes.path;

    // Enforce global workspace containment BEFORE any filesystem existence checks.
    const [allowedRoots, buildRoots] = await Promise.all([
      this.allowedWorkspacesAsync(),
      canonicalFoldersAsync(extraRoots),
    ]);
    const permittedRoots = [...allowedRoots, ...buildRoots];
    if (permittedRoots.length === 0) {
      return refuse(
        "Refused workspace request: no approved or connected IDE workspace is configured.",
      );
    }
    if (!permittedRoots.some((root) => isInsideCanonical(targetFileCanon, root))) {
      return refuse("Refused opening file outside the approved workspace.");
    }
    if (canonWorkspace && !isPathInsideWorkspace(targetFileCanon, canonWorkspace)) {
      return refuse("Refused opening file outside the workspace.");
    }

    let st;
    try {
      st = await stat(targetFileCanon);
    } catch {
      return {
        ok: false,
        refused: false,
        reason: `File does not exist inside the approved workspace: "${targetFileCanon}".`,
      };
    }
    if (!st.isFile()) {
      return refuse("Refused opening a path that is not a regular file.");
    }
    return { ok: true, file: targetFileCanon, workspace: canonWorkspace };
  }

  /**
   * The session half: today's rule first, unchanged (the session the query's workspace or the
   * file's folder picks, holding the file in its permission workspaces). Only where no such
   * session holds the file may the build-root pick (G30) name one; with none, today's no stands.
   */
  private openSessionHalf(
    file: string,
    extraRoots: readonly string[],
    canonWorkspace?: string,
  ): OpenSessionHalf {
    const cannotOpen = (session: IdeClientSession): OpenSessionHalf => ({
      ok: false,
      refused: false,
      source: "ide",
      clientId: session.clientId,
      reason: "Connected IDE extension does not advertise the openLocation capability.",
    });

    const sessionHint = canonWorkspace ?? dirname(file);
    const session =
      this.selectSession(sessionHint, "openLocation") ?? this.selectSession(sessionHint);
    let todaysNo: OpenSessionHalf;
    if (!session) {
      todaysNo = {
        ok: false,
        refused: false,
        source: "none",
        reason: canonWorkspace
          ? `No connected IDE session has workspace "${canonWorkspace}" open.`
          : "No IDE extension is currently connected to Astra's IDE Bridge.",
      };
    } else {
      const permittedRoots = this.getAllowedWorkspaces();
      const sessionAllowedRoots = session.workspaces.filter((ws) =>
        permittedRoots.some((root) => isPathInsideWorkspace(ws, root)),
      );
      if (sessionAllowedRoots.some((ws) => isPathInsideWorkspace(file, ws))) {
        return session.capabilities.has("openLocation")
          ? { ok: true, session, replyBounds: { workspaces: sessionAllowedRoots } }
          : cannotOpen(session);
      }
      todaysNo = {
        ok: false,
        refused: true,
        reason: "Refused opening file outside the connected IDE's approved open workspaces.",
      };
    }

    const pick = this.buildRootSessionFor(file, extraRoots);
    if (!pick) return todaysNo;
    return pick.session.capabilities.has("openLocation")
      ? {
          ok: true,
          session: pick.session,
          replyBounds: { buildRoots: pick.buildRoots, folders: pick.folders },
        }
      : cannotOpen(pick.session);
  }

  /**
   * G30: which session opens a file that an approved build root (one of `extraRoots`) already
   * permits. The permission is that root plus the file half's disk check; a session's presence
   * folders only pick the window. A session qualifies when one of its local presence folders
   * holds the file: a folder inside the file's folder does not count, nor does one named through
   * a remote URI. The order is total, never "first to say hello": a session advertising
   * openLocation first, then the longest folder, then the latest heard, then the lowest sessionId.
   *
   * Every bridge session is authenticated by the bearer token in the user-only state file; there
   * is no separate pairing state, so a session picked here is trusted no further than that.
   */
  private buildRootSessionFor(
    file: string,
    extraRoots: readonly string[],
  ): { session: IdeClientSession; buildRoots: string[]; folders: string[] } | null {
    const fileNorm = normalizeCompare(resolve(file));
    const buildRoots = extraRoots.filter(
      (root) => isAbsolute(root) && isNormalizedInside(fileNorm, normalizeCompare(resolve(root))),
    );
    if (buildRoots.length === 0) return null;
    const ranked = [...this.sessions.values()]
      .map((session) => ({
        session,
        longest: Math.max(
          -1,
          ...session.localPresenceWorkspaces
            .map((folder) => normalizeCompare(folder))
            .filter((folder) => isNormalizedInside(fileNorm, folder))
            .map((folder) => folder.length),
        ),
      }))
      .filter(({ longest }) => longest >= 0)
      .sort(
        (a, b) =>
          Number(b.session.capabilities.has("openLocation")) -
            Number(a.session.capabilities.has("openLocation")) ||
          b.longest - a.longest ||
          b.session.lastSeenAt.localeCompare(a.session.lastSeenAt) ||
          Number(a.session.sessionId > b.session.sessionId) -
            Number(a.session.sessionId < b.session.sessionId),
      );
    const top = ranked[0];
    return top
      ? { session: top.session, buildRoots, folders: [...top.session.localPresenceWorkspaces] }
      : null;
  }

  async runTests(query: IdeRunTestsQuery): Promise<IdeTestRunResult> {
    const canonWorkspace = canonicalizeWorkspaceDir(query.workspace);
    this.assertWorkspaceAllowed(canonWorkspace);
    // Validate command / target / filter upfront before dispatching anywhere
    if (typeof query.command === "string" && hasControlChars(query.command)) {
      throw new Error("Refused disallowed test runner command with control characters.");
    }
    const rawCommand = typeof query.command === "string" ? query.command.trim() : "";
    const isGoCommand = rawCommand === "go test" || rawCommand.startsWith("go test ");
    const safeTarget =
      typeof query.target === "string" && (query.target.trim() || hasControlChars(query.target))
        ? sanitizeWorkspaceTestTarget(query.target, canonWorkspace, {
            ...(isGoCommand || (!rawCommand && existsSync(join(canonWorkspace, "go.mod")))
              ? { allowGoEllipsis: true }
              : {}),
          })
        : undefined;
    const resolvedPreview = resolveSafeTestInvocation(canonWorkspace, {
      ...(query.command !== undefined ? { command: query.command } : {}),
      ...(safeTarget !== undefined ? { target: safeTarget } : {}),
      ...(query.filter !== undefined ? { filter: query.filter } : {}),
    });

    if (this.activeTestRun !== null) {
      throw new IdeTestRunConflictError("A test run is already in progress.");
    }

    const timeoutMs = Math.max(
      MIN_TEST_TIMEOUT_MS,
      Math.min(MAX_TEST_TIMEOUT_MS, Math.round(query.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS)),
    );

    const runId = `run-${randomUUID()}`;
    const runController = new AbortController();
    const forwardCallerAbort = (): void => {
      runController.abort(query.signal?.reason ?? new Error("Test run cancelled."));
    };
    if (query.signal) {
      if (query.signal.aborted) {
        forwardCallerAbort();
      } else {
        query.signal.addEventListener("abort", forwardCallerAbort, { once: true });
      }
    }

    this.activeTestRun = { runId, controller: runController };

    try {
      if (runController.signal.aborted) {
        return {
          ok: false,
          runner: resolvedPreview?.runner ?? "none",
          exitCode: -1,
          passed: 0,
          failed: 0,
          skipped: 0,
          durationMs: 0,
          failures: [],
          output: "",
          summary: `${resolvedPreview?.runner ?? "tests"}: cancelled`,
          via: "direct",
          cancelled: true,
          ...(resolvedPreview?.displayCommand ? { command: resolvedPreview.displayCommand } : {}),
        };
      }

      const session = this.selectSession(canonWorkspace, "runTests");
      if (session) {
        try {
          const rpcTimeoutMs = Math.min(27_000, timeoutMs + 2_000);
          const rpcRes = (await this.callSessionRpc(
            session,
            "ide/runTests",
            {
              runId,
              workspace: canonWorkspace,
              ...(safeTarget ? { target: safeTarget } : {}),
              ...(query.filter ? { filter: query.filter } : {}),
              ...(query.command ? { command: query.command } : {}),
              timeoutMs,
            },
            rpcTimeoutMs,
            {
              signal: runController.signal,
              onCancel: (rpcId) => {
                session.sendJson({
                  jsonrpc: "2.0",
                  method: "ide/cancelRunTests",
                  params: { runId, requestId: rpcId },
                });
              },
            },
          )) as Record<string, unknown> | null;

          if (rpcRes && rpcRes["delegateToDirect"] !== true) {
            const exitCode = typeof rpcRes["exitCode"] === "number" ? rpcRes["exitCode"] : -1;
            const passed = Math.max(0, Math.round(Number(rpcRes["passed"] ?? 0)));
            const failed = Math.max(0, Math.round(Number(rpcRes["failed"] ?? 0)));
            const skipped = Math.max(0, Math.round(Number(rpcRes["skipped"] ?? 0)));
            const durationMs = Math.max(0, Math.round(Number(rpcRes["durationMs"] ?? 0)));
            const runner = typeof rpcRes["runner"] === "string" ? rpcRes["runner"] : "ide";
            const output =
              typeof rpcRes["output"] === "string"
                ? withoutSecrets(rpcRes["output"]).slice(0, MAX_TEST_OUTPUT_CHARS)
                : "";
            const summary =
              typeof rpcRes["summary"] === "string"
                ? withoutSecrets(rpcRes["summary"]).slice(0, 1000)
                : `${runner}: ${passed} passed, ${failed} failed, ${skipped} skipped (exit ${exitCode})`;
            const rawFailures = Array.isArray(rpcRes["failures"]) ? rpcRes["failures"] : [];
            const failures: IdeTestFailure[] = rawFailures
              .map((f): IdeTestFailure | null => {
                if (!f || typeof f !== "object") return null;
                const rec = f as Record<string, unknown>;
                const name = typeof rec["name"] === "string" ? rec["name"] : "test";
                const message = typeof rec["message"] === "string" ? withoutSecrets(rec["message"]) : "";
                const file =
                  typeof rec["file"] === "string" && isPathInsideWorkspace(rec["file"], canonWorkspace)
                    ? rec["file"]
                    : undefined;
                return {
                  name: name.slice(0, 300),
                  ...(file ? { file } : {}),
                  ...(typeof rec["line"] === "number" ? { line: Math.max(1, Math.round(rec["line"])) } : {}),
                  message: message.slice(0, 1000),
                };
              })
              .filter((f): f is IdeTestFailure => f !== null)
              .slice(0, 50);

            const cancelled = rpcRes["cancelled"] === true || runController.signal.aborted;
            const ok = !cancelled && Boolean(rpcRes["ok"]) && exitCode === 0 && failed === 0;
            return {
              ok,
              runner,
              exitCode,
              passed,
              failed,
              skipped,
              durationMs,
              failures,
              output,
              summary,
              via: "ide",
              ...(rpcRes["timedOut"] === true ? { timedOut: true } : {}),
              ...(cancelled ? { cancelled: true } : {}),
              ...(typeof rpcRes["command"] === "string" ? { command: rpcRes["command"] } : {}),
            };
          }
        } catch (err) {
          if (runController.signal.aborted) {
            return {
              ok: false,
              runner: resolvedPreview?.runner ?? "ide",
              exitCode: -1,
              passed: 0,
              failed: 0,
              skipped: 0,
              durationMs: 0,
              failures: [],
              output: "",
              summary: `${resolvedPreview?.runner ?? "ide"}: cancelled`,
              via: "ide",
              cancelled: true,
              ...(resolvedPreview?.displayCommand ? { command: resolvedPreview.displayCommand } : {}),
            };
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (/already in progress/i.test(msg)) {
            throw new IdeTestRunConflictError("A test run is already in progress.", { cause: err });
          }
          // If IDE dropped mid-request before returning, fall through to direct runner only when session is gone
          if (this.sessions.has(session.sessionId)) {
            throw new Error("Connected IDE extension failed while executing tests.", {
              cause: err,
            });
          }
        }
      }

      return await runDirectWorkspaceTests({
        ...query,
        workspace: canonWorkspace,
        timeoutMs,
        signal: runController.signal,
      });
    } finally {
      query.signal?.removeEventListener("abort", forwardCallerAbort);
      if (this.activeTestRun?.runId === runId) {
        this.activeTestRun = null;
      }
    }
  }

  // ---------- HTTP Request Handling ----------

  private sendJsonResponse(res: ServerResponse, status: number, body: Record<string, unknown>): void {
    if (res.writableEnded || res.destroyed) return;
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  private async readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        throw new Error("Request body exceeded maximum allowed size.");
      }
      chunks.push(buf);
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return {};
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Request body must be a JSON object.");
    }
    return parsed as Record<string, unknown>;
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      this.sendJsonResponse(res, 403, { ok: false, error: "Loopback access only." });
      return;
    }
    if ((req.method ?? "").toUpperCase() === "OPTIONS") {
      this.sendJsonResponse(res, 403, { ok: false, error: "CORS preflight is disabled." });
      return;
    }
    if (
      hasDisallowedOriginRequest(req) ||
      !isAllowedLoopbackHostRequest(req, this.boundPort)
    ) {
      this.sendJsonResponse(res, 403, { ok: false, error: "Disallowed Origin or Host header." });
      return;
    }
    if (
      hasDuplicateAuthorizationHeader(req) ||
      !verifyBearerToken(req.headers.authorization, this.token)
    ) {
      this.sendJsonResponse(res, 401, { ok: false, error: "Unauthorized." });
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const pathname = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`).pathname;

    try {
      if (method === "GET" && pathname === "/health") {
        this.sendJsonResponse(res, 200, {
          ok: true,
          protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
          pid: process.pid,
          connectedClients: this.listClients(),
          workspaces: this.listWorkspaces(),
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/workspaces") {
        this.sendJsonResponse(res, 200, {
          ok: true,
          clients: this.listClients(),
          workspaces: this.listWorkspaces(),
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/diagnostics") {
        const body = await this.readJsonBody(req);
        const severityRaw = body["severity"];
        const severity =
          severityRaw === "error" ||
          severityRaw === "warning" ||
          severityRaw === "info" ||
          severityRaw === "hint"
            ? severityRaw
            : undefined;
        const result = await this.getDiagnostics({
          ...(typeof body["workspace"] === "string" ? { workspace: body["workspace"] } : {}),
          ...(typeof body["file"] === "string" ? { file: body["file"] } : {}),
          ...(severity ? { severity } : {}),
        });
        this.sendJsonResponse(res, 200, result as unknown as Record<string, unknown>);
        return;
      }

      if (method === "POST" && pathname === "/v1/cursor") {
        const body = await this.readJsonBody(req);
        const result = await this.getCursorContext({
          ...(typeof body["workspace"] === "string" ? { workspace: body["workspace"] } : {}),
          ...(typeof body["includeHover"] === "boolean" ? { includeHover: body["includeHover"] } : {}),
          ...(typeof body["includeDefinitions"] === "boolean"
            ? { includeDefinitions: body["includeDefinitions"] }
            : {}),
        });
        this.sendJsonResponse(res, 200, result as unknown as Record<string, unknown>);
        return;
      }

      if (method === "POST" && pathname === "/v1/open-location") {
        const body = await this.readJsonBody(req);
        const file = typeof body["file"] === "string" ? body["file"] : "";
        const line = typeof body["line"] === "number" ? body["line"] : Number.NaN;
        if (!file.trim()) {
          this.sendJsonResponse(res, 400, { ok: false, error: "file is required." });
          return;
        }
        if (!Number.isFinite(line) || line < 1) {
          this.sendJsonResponse(res, 400, { ok: false, error: "line must be a positive number." });
          return;
        }
        const result = await this.openLocation({
          ...(typeof body["workspace"] === "string" ? { workspace: body["workspace"] } : {}),
          file,
          line,
          ...(typeof body["column"] === "number" ? { column: body["column"] } : {}),
          ...(typeof body["preserveFocus"] === "boolean"
            ? { preserveFocus: body["preserveFocus"] }
            : {}),
          ...(typeof body["preview"] === "boolean" ? { preview: body["preview"] } : {}),
        });
        this.sendJsonResponse(res, 200, result as unknown as Record<string, unknown>);
        return;
      }

      if (method === "POST" && pathname === "/v1/run-tests") {
        const body = await this.readJsonBody(req);
        const workspace = typeof body["workspace"] === "string" ? body["workspace"] : "";
        if (!workspace.trim()) {
          this.sendJsonResponse(res, 400, { ok: false, error: "workspace is required." });
          return;
        }
        const disconnectController = new AbortController();
        const onDisconnect = (): void => {
          if (!res.writableEnded) {
            disconnectController.abort(new Error("Client disconnected."));
          }
        };
        req.on("aborted", onDisconnect);
        res.on("close", onDisconnect);
        if ((!req.complete && req.destroyed) || res.destroyed || req.socket.destroyed) {
          onDisconnect();
        }
        try {
          const result = await this.runTests({
            workspace,
            ...(typeof body["target"] === "string" ? { target: body["target"] } : {}),
            ...(typeof body["filter"] === "string" ? { filter: body["filter"] } : {}),
            ...(typeof body["command"] === "string" ? { command: body["command"] } : {}),
            ...(typeof body["timeoutMs"] === "number" ? { timeoutMs: body["timeoutMs"] } : {}),
            signal: disconnectController.signal,
          });
          this.sendJsonResponse(res, 200, result as unknown as Record<string, unknown>);
        } finally {
          req.off("aborted", onDisconnect);
          res.off("close", onDisconnect);
        }
        return;
      }

      this.sendJsonResponse(res, 404, { ok: false, error: "Not found." });
    } catch (err) {
      if (err instanceof IdeTestRunConflictError) {
        this.sendJsonResponse(res, 409, { ok: false, error: "A test run is already in progress." });
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = /Refused|outside the workspace|symlink loop/i.test(message) ? 403 : 400;
      this.sendJsonResponse(res, status, { ok: false, error: withoutSecrets(message) });
    }
  }

  // ---------- WebSocket Upgrade & JSON-RPC Handling ----------

  private handleWsUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    const reject = (code: number, text: string): void => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };

    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) {
      reject(403, "Forbidden");
      return;
    }
    if (
      hasDisallowedOriginRequest(req) ||
      !isAllowedLoopbackHostRequest(req, this.boundPort)
    ) {
      reject(403, "Forbidden");
      return;
    }
    if (
      hasDuplicateAuthorizationHeader(req) ||
      !verifyBearerToken(req.headers.authorization, this.token)
    ) {
      reject(401, "Unauthorized");
      return;
    }

    const pathname = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort}`).pathname;
    if (pathname !== "/ws") {
      reject(404, "Not Found");
      return;
    }

    const wsKey = typeof req.headers["sec-websocket-key"] === "string" ? req.headers["sec-websocket-key"].trim() : "";
    if (!wsKey) {
      reject(400, "Bad Request");
      return;
    }

    if (this.sessions.size >= this.maxSessions) {
      reject(503, "Service Unavailable");
      return;
    }

    const accept = createHash("sha1").update(`${wsKey}${WS_GUID}`).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    const sessionId = `ide-${randomUUID()}`;
    const now = new Date().toISOString();
    const pendingRpc = new Map<string, PendingRpc>();

    const sendRaw = (payload: Buffer, opcode = 0x1): void => {
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeWsFrame(payload, opcode));
      }
    };

    let cleanedUp = false;
    const cleanupSession = (reason = "IDE session disconnected."): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      this.sessions.delete(sessionId);
      for (const pending of session.pendingRpc.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(reason));
      }
      session.pendingRpc.clear();
      this.emitDiagnosticsSnapshot();
      this.emitClientsChanged();
    };

    const session: IdeClientSession = {
      sessionId,
      socket,
      clientId: sessionId,
      ide: "unknown",
      protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
      workspaces: [],
      presenceWorkspaces: [],
      localPresenceWorkspaces: [],
      capabilities: new Set<string>(),
      connectedAt: now,
      lastSeenAt: now,
      diagnosticsByFile: new Map<string, IdeDiagnostic[]>(),
      lastCursor: null,
      pendingRpc,
      sendJson: (payload) => {
        sendRaw(Buffer.from(JSON.stringify(payload), "utf8"), 0x1);
      },
      close: () => {
        cleanupSession("IDE session closed.");
        if (!socket.destroyed) {
          try {
            sendRaw(Buffer.from([0x03, 0xe8]), 0x8);
          } catch {
            // ignore
          }
          socket.destroy();
        }
      },
    };

    this.sessions.set(sessionId, session);

    let rxBuf: Buffer = Buffer.alloc(0);
    let fragChunks: Buffer[] = [];
    let fragOpcode = 0;

    const processChunk = (chunk: Buffer): void => {
      if (chunk.length === 0) return;
      rxBuf = Buffer.concat([rxBuf, chunk]);
      const decoded = decodeWsFrames(rxBuf);
      rxBuf = decoded.rest;

      if (decoded.protocolError) {
        sendRaw(Buffer.from([0x03, 0xf1]), 0x8); // 1009 Message Too Big
        socket.destroy();
        return;
      }

      for (const frame of decoded.frames) {
        if (!frame.masked) {
          // RFC 6455 §5.1: client-to-server frames MUST be masked
          sendRaw(Buffer.from([0x03, 0xea]), 0x8); // 1002 Protocol Error
          socket.destroy();
          return;
        }
        if (frame.opcode === 0x8) {
          sendRaw(Buffer.from([0x03, 0xe8]), 0x8);
          socket.end();
          return;
        }
        if (frame.opcode === 0x9) {
          sendRaw(frame.data, 0xa); // Pong
          session.lastSeenAt = new Date().toISOString();
          continue;
        }
        if (frame.opcode === 0xa) {
          session.lastSeenAt = new Date().toISOString();
          continue;
        }

        if (frame.opcode === 0x1) {
          if (frame.fin) {
            this.handleWsTextMessage(session, frame.data.toString("utf8"));
          } else {
            fragOpcode = 0x1;
            fragChunks = [frame.data];
          }
        } else if (frame.opcode === 0x0 && fragOpcode === 0x1) {
          fragChunks.push(frame.data);
          const totalSize = fragChunks.reduce((acc, b) => acc + b.length, 0);
          if (totalSize > MAX_WS_FRAME_BYTES) {
            sendRaw(Buffer.from([0x03, 0xf1]), 0x8);
            socket.destroy();
            return;
          }
          if (frame.fin) {
            const full = Buffer.concat(fragChunks).toString("utf8");
            fragChunks = [];
            fragOpcode = 0;
            this.handleWsTextMessage(session, full);
          }
        }
      }
    };

    socket.on("data", processChunk);
    // Node http.Server sockets default to allowHalfOpen=true: a client crash / raw TCP FIN
    // without an RFC 6455 0x8 close frame emits 'end' without 'close', so clean up & destroy
    // immediately on 'end' to prevent permanent session-slot leaks and hung pending RPCs.
    socket.on("end", () => {
      cleanupSession("IDE session disconnected.");
      if (!socket.destroyed) {
        socket.destroy();
      }
    });
    socket.on("close", () => {
      cleanupSession("IDE session disconnected.");
    });
    socket.on("error", () => {
      cleanupSession("IDE session disconnected.");
      if (!socket.destroyed) {
        socket.destroy();
      }
    });

    if (head.length > 0) {
      processChunk(head);
    }
  }

  private sanitizeWorkspaceList(
    raw: unknown,
    canonicalize: (dir: string) => string = canonicalizeWorkspaceDir,
  ): string[] {
    if (!Array.isArray(raw)) return [];
    const configured = this.getConfiguredAllowedWorkspaces();
    // When no allowedWorkspaces are configured and connected IDE workspaces are disabled (default),
    // never accept IDE-advertised workspaces (prevents bearer holder from claiming `/` or `$HOME`).
    if (configured.length === 0 && !this.allowConnectedIdeWorkspaces) {
      return [];
    }
    const valid: string[] = [];
    for (const item of raw) {
      if (valid.length >= MAX_SESSION_WORKSPACES) break;
      if (typeof item !== "string" || !item.trim()) continue;
      const trimmedItem = item.trim();
      const resolvedItem = isVscodeRemoteUri(trimmedItem)
        ? mapRemoteWorkspaceUri(
            trimmedItem,
            this.getRemoteWorkspaceMap(),
            configured.length > 0 ? configured : undefined,
          )
        : trimmedItem;
      if (!resolvedItem) continue;
      try {
        const canon = canonicalize(resolvedItem);
        // Whenever allowedWorkspaces is configured (non-empty), strictly intersect so a connected
        // IDE can NEVER widen the allowlist to `/` or `$HOME`.
        if (configured.length > 0 && !configured.some((root) => isPathInsideWorkspace(canon, root))) {
          continue;
        }
        valid.push(canon);
      } catch {
        // ignore invalid or non-existent workspace entries
      }
    }
    return [...new Set(valid)];
  }

  /**
   * The IDE's folders for her presence, and for choosing which session opens a file that an
   * approved build root already permits (G30): each must be an existing absolute folder (remote
   * ones only through his own remote map), canonical, at most MAX_SESSION_WORKSPACES. A
   * filesystem root is dropped, since a project is never one and it would match every path.
   * Unlike `sanitizeWorkspaceList` it does not intersect with the allowed roots, so these folders
   * grant nothing by themselves: never use them for a permission, a tool's workspace, a context
   * answer or a log line. The worst a false entry can do is send her avatar to an IDE window, or
   * send that IDE the path, line and column of a file a build root permits. `local` holds the
   * folders named as local paths: only those may choose the session for a build-root file.
   */
  private presenceWorkspaceList(
    raw: unknown,
    canonicalize: (dir: string) => string = canonicalizeWorkspaceDir,
  ): { folders: string[]; local: string[] } {
    if (!Array.isArray(raw)) return { folders: [], local: [] };
    const valid = new Set<string>();
    const local = new Set<string>();
    for (const item of raw) {
      if (valid.size >= MAX_SESSION_WORKSPACES) break;
      if (typeof item !== "string" || !item.trim()) continue;
      const trimmedItem = item.trim();
      const remote = isVscodeRemoteUri(trimmedItem);
      const localItem = remote
        ? mapRemoteWorkspaceUri(trimmedItem, this.getRemoteWorkspaceMap())
        : trimmedItem;
      if (!localItem) continue;
      try {
        const canon = canonicalize(localItem);
        if (parse(canon).root === canon) continue;
        valid.add(canon);
        if (!remote) local.add(canon);
      } catch {
        // Not an existing absolute folder: nothing to look for.
      }
    }
    return { folders: [...valid], local: [...local] };
  }

  private countSessionDiagnostics(session: IdeClientSession): number {
    let total = 0;
    for (const list of session.diagnosticsByFile.values()) {
      total += list.length;
    }
    return total;
  }

  private applySessionDiagnostics(
    session: IdeClientSession,
    params: Record<string, unknown>,
  ): void {
    const fullSync = params["fullSync"] === true;
    const rawList = Array.isArray(params["diagnostics"]) ? params["diagnostics"] : [];

    if (fullSync) {
      session.diagnosticsByFile.clear();
      let total = 0;
      for (const item of rawList) {
        if (total >= this.maxTotalDiagnosticsPerSession) break;
        const diag = normalizeDiagnostic(item, (uri) => this.mapRemoteUriForServer(uri));
        if (!diag) continue;
        const key = normalizeCompare(diag.file);
        let bucket = session.diagnosticsByFile.get(key);
        if (!bucket) {
          if (session.diagnosticsByFile.size >= this.maxDiagnosticFilesPerSession) {
            continue;
          }
          bucket = [];
          session.diagnosticsByFile.set(key, bucket);
        }
        if (bucket.length >= this.maxDiagnosticsPerFile) {
          continue;
        }
        bucket.push(diag);
        total += 1;
      }
      return;
    }

    const rawFileInput = typeof params["file"] === "string" ? params["file"].trim() : "";
    const rawFile = isVscodeRemoteUri(rawFileInput)
      ? (this.mapRemoteUriForServer(rawFileInput) ?? "")
      : rawFileInput;
    if (!rawFile || rawFile.length > MAX_DIAGNOSTIC_FILE_PATH_CHARS) return;

    const key = normalizeCompare(rawFile);
    const maxForThisFile = Math.min(
      this.maxDiagnosticsPerFile,
      this.maxTotalDiagnosticsPerSession,
    );
    const list: IdeDiagnostic[] = [];
    for (const item of rawList) {
      if (list.length >= maxForThisFile) break;
      const diag = normalizeDiagnostic(item, (uri) => this.mapRemoteUriForServer(uri));
      if (diag) list.push(diag);
    }

    // Remove existing key first so re-insertion refreshes LRU/FIFO order.
    session.diagnosticsByFile.delete(key);
    if (list.length === 0) return;

    while (session.diagnosticsByFile.size >= this.maxDiagnosticFilesPerSession) {
      const oldestKey = session.diagnosticsByFile.keys().next().value;
      if (oldestKey === undefined) break;
      session.diagnosticsByFile.delete(oldestKey);
    }

    let currentTotal = this.countSessionDiagnostics(session);
    while (
      currentTotal + list.length > this.maxTotalDiagnosticsPerSession &&
      session.diagnosticsByFile.size > 0
    ) {
      const oldestKey = session.diagnosticsByFile.keys().next().value;
      if (oldestKey === undefined) break;
      const removed = session.diagnosticsByFile.get(oldestKey);
      session.diagnosticsByFile.delete(oldestKey);
      currentTotal -= removed?.length ?? 0;
    }

    session.diagnosticsByFile.set(key, list);
  }

  private handleWsTextMessage(session: IdeClientSession, rawText: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    session.lastSeenAt = new Date().toISOString();

    // JSON-RPC response to a Bridge -> IDE request
    if (typeof msg["id"] === "string" && !("method" in msg)) {
      const pending = session.pendingRpc.get(msg["id"]);
      if (!pending) return;
      session.pendingRpc.delete(msg["id"]);
      clearTimeout(pending.timer);
      if (msg["error"] && typeof msg["error"] === "object") {
        const errRec = msg["error"] as Record<string, unknown>;
        pending.reject(new Error(String(errRec["message"] ?? "IDE RPC error")));
      } else {
        pending.resolve(msg["result"]);
      }
      return;
    }

    const method = typeof msg["method"] === "string" ? msg["method"] : "";
    const params =
      msg["params"] && typeof msg["params"] === "object" && !Array.isArray(msg["params"])
        ? (msg["params"] as Record<string, unknown>)
        : {};

    switch (method) {
      case "ide/hello": {
        if (typeof params["clientId"] === "string" && params["clientId"].trim()) {
          session.clientId = params["clientId"].trim().slice(0, 120);
        }
        if (typeof params["ide"] === "string" && params["ide"].trim()) {
          session.ide = params["ide"].trim().slice(0, 64);
        } else if (typeof params["clientName"] === "string" && params["clientName"].trim()) {
          session.ide = params["clientName"].trim().slice(0, 64);
        }
        if (typeof params["ideVersion"] === "string") {
          session.ideVersion = params["ideVersion"].slice(0, 64);
        }
        if (typeof params["extensionVersion"] === "string") {
          session.extensionVersion = params["extensionVersion"].slice(0, 64);
        }
        if (typeof params["protocolVersion"] === "number") {
          session.protocolVersion = params["protocolVersion"];
        }
        const canonicalize = canonicalizeEachOnce();
        session.workspaces = this.sanitizeWorkspaceList(params["workspaces"], canonicalize);
        const presence = this.presenceWorkspaceList(params["workspaces"], canonicalize);
        session.presenceWorkspaces = presence.folders;
        session.localPresenceWorkspaces = presence.local;
        session.capabilities.clear();
        if (Array.isArray(params["capabilities"])) {
          for (const cap of params["capabilities"]) {
            if (session.capabilities.size >= MAX_SESSION_CAPABILITIES) break;
            if (typeof cap === "string" && cap.trim()) {
              session.capabilities.add(cap.trim().slice(0, 64));
            }
          }
        }
        session.sendJson({
          jsonrpc: "2.0",
          method: "bridge/welcome",
          params: {
            protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
            sessionId: session.sessionId,
            serverPid: process.pid,
          },
        });
        this.emitClientsChanged();
        break;
      }
      case "ide/workspacesChanged": {
        const canonicalize = canonicalizeEachOnce();
        session.workspaces = this.sanitizeWorkspaceList(params["workspaces"], canonicalize);
        const presence = this.presenceWorkspaceList(params["workspaces"], canonicalize);
        session.presenceWorkspaces = presence.folders;
        session.localPresenceWorkspaces = presence.local;
        this.emitClientsChanged();
        break;
      }
      case "ide/diagnosticsChanged":
      case "ide/diagnostics": {
        this.applySessionDiagnostics(session, params);
        this.emitDiagnosticsSnapshot();
        break;
      }
      case "ide/cursorChanged":
      case "ide/cursor": {
        session.lastCursor = normalizeCursorContext(params["cursor"], (uri) =>
          this.mapRemoteUriForServer(uri),
        );
        break;
      }
      case "ide/ping": {
        session.sendJson({
          jsonrpc: "2.0",
          method: "bridge/pong",
          params: { at: new Date().toISOString() },
        });
        break;
      }
      default:
        break;
    }
  }
}

export interface AutoStartIdeBridgeOptions extends IdeBridgeServerOptions {
  /**
   * Optional hook invoked immediately with the live `ConfigRedactionSource`-compatible
   * `{ ideBridge: { token, bearerToken, endpoint } }` payload so `supportBundle.ts` always
   * scrubs the ephemeral bearer token.
   */
  registerRedaction?: (source: IdeBridgeRedactionConfig) => void;
}

export type AutoStartIdeBridgeResult =
  | {
      ok: true;
      server: IdeBridgeServer;
      state: IdeBridgeState;
      redaction: IdeBridgeRedactionConfig;
      discoveryWritten: boolean;
      discoveryWarning?: string;
    }
  | {
      ok: false;
      server: null;
      state: null;
      redaction: null;
      discoveryWritten: false;
      error: string;
    };

/**
 * Auto-starts `IdeBridgeServer` on loopback (`127.0.0.1`) with a per-session CSPRNG bearer token,
 * strict `Host`/`Origin` anti-CSRF/DNS-rebinding validation, zero-friction `0o600` durable
 * discovery state pointer for VS Code, and automatic `supportBundle.ts` redaction registration.
 * Never throws on startup failure; fails closed cleanly so daemon boot stays healthy.
 */
export async function autoStartIdeBridge(
  options: AutoStartIdeBridgeOptions = {},
): Promise<AutoStartIdeBridgeResult> {
  const { registerRedaction, onTokenReady, ...serverOptions } = options;
  const requestedStateFile =
    serverOptions.stateFilePath === undefined
      ? defaultIdeBridgeStatePath()
      : serverOptions.stateFilePath;

  const notifyToken = (event: IdeBridgeTokenReadyEvent): void => {
    registerRedaction?.(event.redaction);
    onTokenReady?.(event);
  };

  const primary = new IdeBridgeServer({
    port: 0,
    ...serverOptions,
    stateFilePath: requestedStateFile,
    onTokenReady: notifyToken,
  });

  try {
    const state = await primary.start();
    const redaction = primary.getRedactionConfig();
    return {
      ok: true,
      server: primary,
      state,
      redaction,
      discoveryWritten: requestedStateFile !== null,
    };
  } catch (err) {
    await primary.stop().catch(() => undefined);
    const primaryReason = err instanceof Error ? err.message : String(err);
    // If writing the ephemeral discovery pointer failed (e.g. unsafe/read-only path), retry
    // strictly in-memory with `stateFilePath: null` so loopback in-process queries still work.
    if (requestedStateFile !== null && /discovery|EACCES|EPERM|EROFS|symlink/i.test(primaryReason)) {
      const memOnly = new IdeBridgeServer({
        port: 0,
        ...serverOptions,
        stateFilePath: null,
        onTokenReady: notifyToken,
      });
      try {
        const state = await memOnly.start();
        const redaction = memOnly.getRedactionConfig();
        return {
          ok: true,
          server: memOnly,
          state,
          redaction,
          discoveryWritten: false,
          discoveryWarning: withoutSecrets(primaryReason),
        };
      } catch (fallbackErr) {
        await memOnly.stop().catch(() => undefined);
        return {
          ok: false,
          server: null,
          state: null,
          redaction: null,
          discoveryWritten: false,
          error: withoutSecrets(
            fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
          ),
        };
      }
    }
    return {
      ok: false,
      server: null,
      state: null,
      redaction: null,
      discoveryWritten: false,
      error: withoutSecrets(primaryReason),
    };
  }
}

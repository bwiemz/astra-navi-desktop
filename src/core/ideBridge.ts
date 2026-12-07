import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withoutSecrets } from "./secrets.ts";

export const IDE_BRIDGE_PROTOCOL_VERSION = 1;
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_TEST_OUTPUT_CHARS = 32 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const DEFAULT_TEST_TIMEOUT_MS = 60_000;
const MIN_TEST_TIMEOUT_MS = 1_000;
const MAX_TEST_TIMEOUT_MS = 180_000;
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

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

export interface IdeRunTestsQuery {
  workspace: string;
  target?: string;
  filter?: string;
  command?: string;
  timeoutMs?: number;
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
      if (hops > 64) return { path: candidate, loop: true };
      let rawTarget: string;
      try {
        rawTarget = readlinkSync(candidate);
      } catch {
        return { path: candidate, loop: true };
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

  return { path: buildPath(resolvedSegs), loop: false };
}

function normalizeCompare(input: string): string {
  const norm = input.replace(/\\/g, "/").replace(/(?<!\/)\/+$/, "") || "/";
  return process.platform === "win32" ? norm.toLowerCase() : norm;
}

function isNormalizedInside(pathNorm: string, folderNorm: string): boolean {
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

function isAllowedLoopbackHostHeader(hostHeader: string | undefined, expectedPort: number): boolean {
  if (!hostHeader) return true;
  const clean = hostHeader.trim().toLowerCase();
  return (
    clean === `127.0.0.1:${expectedPort}` ||
    clean === `localhost:${expectedPort}` ||
    clean === `[::1]:${expectedPort}` ||
    clean === "127.0.0.1" ||
    clean === "localhost"
  );
}

function hasDisallowedOriginHeader(originHeader: string | undefined): boolean {
  if (originHeader === undefined || originHeader.trim() === "") return false;
  // Native clients / Node / VS Code Extension Host do not send browser Origin headers.
  return true;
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

function validateRunnerArgs(
  runner: string,
  extra: readonly string[],
  workspaceDir: string,
): void {
  const policy = RUNNER_ARG_POLICIES[runner];
  if (!policy) {
    throw new Error(`Refused unknown test runner "${runner}".`);
  }
  for (let i = 0; i < extra.length; i += 1) {
    const arg = extra[i] ?? "";
    if (!arg || arg.length > 200 || hasForbiddenCommandChars(arg) || /['"]/.test(arg)) {
      throw new Error(`Refused unsafe test argument "${arg.slice(0, 40)}".`);
    }
    if (i === 0 && policy.subcommands?.has(arg)) {
      continue;
    }
    if (arg.startsWith("-")) {
      if (policy.exactFlags.has(arg)) {
        continue;
      }
      const eqIdx = arg.indexOf("=");
      if (eqIdx > 0) {
        const flag = arg.slice(0, eqIdx);
        const val = arg.slice(eqIdx + 1);
        if (!policy.filterValueFlags.has(flag)) {
          throw new Error(`Refused disallowed test runner flag "${flag}".`);
        }
        assertSafeFilterValue(val, `value for flag "${flag}"`);
        continue;
      }
      if (policy.filterValueFlags.has(arg)) {
        const next = extra[i + 1];
        if (next === undefined) {
          throw new Error(`Missing value for test runner flag "${arg}".`);
        }
        assertSafeFilterValue(next, `value for flag "${arg}"`);
        i += 1;
        continue;
      }
      throw new Error(`Refused disallowed test runner flag "${arg}".`);
    }

    if (policy.positionalKind === "filter") {
      if (arg.includes("/") || arg.includes("\\")) {
        throw new Error(`Refused path-like filter argument "${arg}".`);
      }
      assertSafeFilterValue(arg, "test filter");
    } else {
      const candidate =
        policy.allowGoEllipsis && (arg === "./..." || arg.endsWith("/..."))
          ? arg === "./..."
            ? "."
            : arg.slice(0, -4)
          : arg;
      if (!isPathInsideWorkspace(candidate, workspaceDir)) {
        throw new Error(`Refused test target outside workspace: "${arg}".`);
      }
    }
  }
}

export interface ResolvedTestInvocation {
  runner: string;
  program: string;
  args: string[];
  displayCommand: string;
  jsonReporter?: "vitest" | "jest";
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
        if (target) args.push(target);
        return {
          runner: "node-test",
          program: process.execPath,
          args,
          displayCommand: `node --test${target ? ` ${target}` : ""}`,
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
    if (target) args.push(target);
    if (filter) args.push("-k", filter);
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
    args.push(target);
    return {
      runner: "node-test",
      program: process.execPath,
      args,
      displayCommand: `node --test ${target}`,
    };
  }
  return null;
}

export function resolveSafeTestInvocation(
  workspaceDir: string,
  options: { command?: string; target?: string; filter?: string },
): ResolvedTestInvocation | null {
  let cleanTarget: string | undefined;
  if (typeof options.target === "string" && options.target.trim()) {
    const rawTarget = options.target.trim();
    if (
      rawTarget.startsWith("-") ||
      rawTarget.length > 260 ||
      hasForbiddenCommandChars(rawTarget) ||
      !isPathInsideWorkspace(rawTarget, workspaceDir)
    ) {
      throw new Error("Refused test target outside the workspace or with unsafe characters.");
    }
    const absTarget = isAbsolute(rawTarget) ? rawTarget : join(workspaceDir, rawTarget);
    const rel = relative(workspaceDir, absTarget).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
      throw new Error("Refused test target outside the workspace.");
    }
    cleanTarget = rel;
  }

  let cleanFilter: string | undefined;
  if (typeof options.filter === "string" && options.filter.trim()) {
    cleanFilter = assertSafeFilterValue(options.filter, "test filter");
  }

  const rawCommand = typeof options.command === "string" ? options.command.trim() : "";
  if (!rawCommand) {
    return detectWorkspaceTestRunner(workspaceDir, cleanTarget, cleanFilter);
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
    validateRunnerArgs("npm", extra, workspaceDir);
    const args = [...tokens.slice(1)];
    if (cleanTarget || cleanFilter) {
      if (!args.includes("--")) args.push("--");
      if (cleanTarget) args.push(cleanTarget);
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
    validateRunnerArgs(head, extra, workspaceDir);
    const args = ["test", ...extra];
    if (cleanTarget) args.push(cleanTarget);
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
    validateRunnerArgs("vitest", extra, workspaceDir);
    const local = localBinPath(workspaceDir, "vitest");
    const hasSubcommand = extra[0] === "run";
    const vitestArgs = [...(hasSubcommand ? [] : ["run"]), ...extra];
    if (cleanTarget) vitestArgs.push(cleanTarget);
    if (cleanFilter) vitestArgs.push("-t", cleanFilter);
    return {
      runner: "vitest",
      program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
      args: local ? vitestArgs : ["--no-install", "vitest", ...vitestArgs],
      displayCommand: `vitest ${vitestArgs.join(" ")}`,
    };
  }

  if (head === "jest" || (head === "npx" && second === "jest")) {
    const extra = tokens.slice(head === "npx" ? 2 : 1);
    validateRunnerArgs("jest", extra, workspaceDir);
    const local = localBinPath(workspaceDir, "jest");
    const jestArgs = [...extra];
    if (cleanTarget) jestArgs.push(cleanTarget);
    if (cleanFilter) jestArgs.push("-t", cleanFilter);
    return {
      runner: "jest",
      program: local ?? (process.platform === "win32" ? "npx.cmd" : "npx"),
      args: local ? jestArgs : ["--no-install", "jest", ...jestArgs],
      displayCommand: `jest ${jestArgs.join(" ")}`,
    };
  }

  if (head === "node" && second === "--test") {
    const extra = tokens.slice(2);
    validateRunnerArgs("node-test", extra, workspaceDir);
    const args = ["--test", ...extra];
    if (cleanFilter) args.push(`--test-name-pattern=${cleanFilter}`);
    if (cleanTarget) args.push(cleanTarget);
    return {
      runner: "node-test",
      program: process.execPath,
      args,
      displayCommand: `node ${args.join(" ")}`,
    };
  }

  if (head === "pytest") {
    const extra = tokens.slice(1);
    validateRunnerArgs("pytest", extra, workspaceDir);
    const args = [...extra];
    if (cleanTarget) args.push(cleanTarget);
    if (cleanFilter) args.push("-k", cleanFilter);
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
    validateRunnerArgs("go", extra, workspaceDir);
    const args = ["test", ...extra];
    if (cleanFilter) args.push("-run", cleanFilter);
    if (cleanTarget) args.push(cleanTarget);
    return {
      runner: "go",
      program: "go",
      args,
      displayCommand: `go ${args.join(" ")}`,
    };
  }

  if (head === "dotnet" && second === "test") {
    const extra = tokens.slice(2);
    validateRunnerArgs("dotnet", extra, workspaceDir);
    const args = ["test", ...extra];
    if (cleanFilter) args.push("--filter", cleanFilter);
    if (cleanTarget) args.push(cleanTarget);
    return {
      runner: "dotnet",
      program: "dotnet",
      args,
      displayCommand: `dotnet ${args.join(" ")}`,
    };
  }

  throw new Error("Refused disallowed test runner command.");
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
  const started = Date.now();

  return new Promise<IdeTestRunResult>((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const child = spawn(invocation.program, invocation.args, {
      cwd: canonWorkspace,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0" },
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

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => {
        if (!settled) child.kill("SIGKILL");
      }, 1500).unref();
    }, timeoutMs);
    timer.unref();

    const finish = (exitCode: number, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationMs = Math.max(0, Date.now() - started);
      const rawOutput = withoutSecrets(
        stripAnsi([stdout, stderr, spawnError].filter(Boolean).join("\n")).trim(),
      ).slice(0, MAX_TEST_OUTPUT_CHARS);
      const parsed = parseTestRunOutput(invocation.runner, stdout, stderr, exitCode);
      const failures = parsed.failures.map((f) => ({
        ...f,
        message: withoutSecrets(f.message),
      }));
      const summary = timedOut
        ? `${invocation.runner}: timed out after ${timeoutMs}ms`
        : spawnError
          ? `${invocation.runner}: failed to launch (${withoutSecrets(spawnError)})`
          : withoutSecrets(parsed.summary);
      resolvePromise({
        ok: !timedOut && !spawnError && exitCode === 0 && parsed.failed === 0,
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
        command: invocation.displayCommand,
      });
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
  capabilities: Set<string>;
  connectedAt: string;
  lastSeenAt: string;
  diagnosticsByFile: Map<string, IdeDiagnostic[]>;
  lastCursor: IdeCursorContext | null;
  pendingRpc: Map<string, PendingRpc>;
  sendJson: (payload: Record<string, unknown>) => void;
  close: () => void;
}

// ---------- Diagnostic / Cursor Normalization ----------

function normalizeSeverity(raw: unknown): IdeDiagnosticSeverity {
  if (raw === "error" || raw === 0 || raw === 1) return "error";
  if (raw === "warning" || raw === 2) return "warning";
  if (raw === "hint" || raw === 4) return "hint";
  return "info";
}

function normalizeDiagnostic(raw: unknown): IdeDiagnostic | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const fileRaw = typeof r["file"] === "string" ? r["file"] : typeof r["uri"] === "string" ? decodeFileUriInput(r["uri"]) : "";
  const message = typeof r["message"] === "string" ? r["message"].trim() : "";
  if (!fileRaw || !message) return null;
  const line = typeof r["line"] === "number" && Number.isFinite(r["line"]) ? Math.max(1, Math.round(r["line"])) : 1;
  const column = typeof r["column"] === "number" && Number.isFinite(r["column"]) ? Math.max(1, Math.round(r["column"])) : 1;
  const endLine = typeof r["endLine"] === "number" && Number.isFinite(r["endLine"]) ? Math.max(line, Math.round(r["endLine"])) : line;
  const endColumn = typeof r["endColumn"] === "number" && Number.isFinite(r["endColumn"]) ? Math.max(1, Math.round(r["endColumn"])) : column;
  const diag: IdeDiagnostic = {
    file: fileRaw,
    line,
    column,
    endLine,
    endColumn,
    severity: normalizeSeverity(r["severity"]),
    message: withoutSecrets(message).slice(0, 1000),
    ...(typeof r["uri"] === "string" ? { uri: r["uri"] } : {}),
    ...(typeof r["source"] === "string" && r["source"] ? { source: r["source"].slice(0, 80) } : {}),
    ...(typeof r["code"] === "string" || typeof r["code"] === "number" ? { code: r["code"] } : {}),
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

function normalizeCursorContext(raw: unknown): IdeCursorContext | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const file = typeof r["file"] === "string" ? r["file"] : "";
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
          return {
            file: loc["file"],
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
  private server: Server | null = null;
  private boundPort = 0;
  private startedAt = "";
  private readonly sessions = new Map<string, IdeClientSession>();
  private rpcSeq = 0;

  constructor(options: IdeBridgeServerOptions = {}) {
    this.requestedPort = options.port ?? 0;
    this.token = options.token?.trim() || randomBytes(32).toString("hex");
    this.stateFilePath =
      options.stateFilePath === undefined ? defaultIdeBridgeStatePath() : options.stateFilePath;
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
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

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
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

    return state;
  }

  async stop(): Promise<void> {
    for (const session of this.sessions.values()) {
      session.close();
    }
    this.sessions.clear();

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
  }

  private async writeStateFile(statePath: string, state: IdeBridgeState): Promise<void> {
    const dir = dirname(statePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${statePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const payload = `${JSON.stringify(state, null, 2)}\n`;
    await writeFile(tmpPath, payload, { mode: 0o600, encoding: "utf8" });
    if (process.platform !== "win32") {
      await chmod(tmpPath, 0o600).catch(() => undefined);
    }
    await rename(tmpPath, statePath);
    if (process.platform !== "win32") {
      await chmod(statePath, 0o600).catch(() => undefined);
    }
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
  ): Promise<unknown> {
    const id = `rpc-${++this.rpcSeq}-${randomUUID().slice(0, 8)}`;
    return new Promise<unknown>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        session.pendingRpc.delete(id);
        rejectRpc(new Error(`IDE RPC "${method}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref();
      session.pendingRpc.set(id, { resolve: resolveRpc, reject: rejectRpc, timer });
      try {
        session.sendJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        session.pendingRpc.delete(id);
        rejectRpc(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async getDiagnostics(query: IdeDiagnosticsQuery = {}): Promise<IdeDiagnosticsResponse> {
    let canonWorkspace: string | undefined;
    if (typeof query.workspace === "string" && query.workspace.trim()) {
      canonWorkspace = canonicalizeWorkspaceDir(query.workspace);
    }

    let targetFileCanon: string | undefined;
    if (typeof query.file === "string" && query.file.trim()) {
      const rawFile = query.file.trim();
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

    const allowedRoots = canonWorkspace ? [canonWorkspace] : session.workspaces;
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
        reason: "Refused unscoped diagnostic inspection because the connected IDE has no open workspaces.",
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
      .map(normalizeDiagnostic)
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
      canonWorkspace = canonicalizeWorkspaceDir(query.workspace);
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

    const allowedRoots = canonWorkspace ? [canonWorkspace] : session.workspaces;
    if (allowedRoots.length === 0) {
      return {
        ok: false,
        cursor: null,
        source: "ide",
        clientId: session.clientId,
        reason: "Refused unscoped cursor context because the connected IDE has no open workspaces.",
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
        cursor = normalizeCursorContext(rpcRes?.["cursor"] ?? null);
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

  async runTests(query: IdeRunTestsQuery): Promise<IdeTestRunResult> {
    const canonWorkspace = canonicalizeWorkspaceDir(query.workspace);
    // Validate command / target / filter upfront before dispatching anywhere
    resolveSafeTestInvocation(canonWorkspace, {
      ...(query.command ? { command: query.command } : {}),
      ...(query.target ? { target: query.target } : {}),
      ...(query.filter ? { filter: query.filter } : {}),
    });

    const timeoutMs = Math.max(
      MIN_TEST_TIMEOUT_MS,
      Math.min(MAX_TEST_TIMEOUT_MS, Math.round(query.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS)),
    );

    const session = this.selectSession(canonWorkspace, "runTests");
    if (session) {
      try {
        const rpcRes = (await this.callSessionRpc(
          session,
          "ide/runTests",
          {
            workspace: canonWorkspace,
            ...(query.target ? { target: query.target } : {}),
            ...(query.filter ? { filter: query.filter } : {}),
            ...(query.command ? { command: query.command } : {}),
            timeoutMs,
          },
          timeoutMs + 5_000,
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

          const ok = Boolean(rpcRes["ok"]) && exitCode === 0 && failed === 0;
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
            ...(typeof rpcRes["command"] === "string" ? { command: rpcRes["command"] } : {}),
          };
        }
      } catch {
        // If IDE dropped mid-request before returning, fall through to direct runner only when session is gone
        if (this.sessions.has(session.sessionId)) {
          throw new Error("Connected IDE extension failed while executing tests.");
        }
      }
    }

    return runDirectWorkspaceTests({ ...query, workspace: canonWorkspace, timeoutMs });
  }

  // ---------- HTTP Request Handling ----------

  private sendJsonResponse(res: ServerResponse, status: number, body: Record<string, unknown>): void {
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
    if (
      hasDisallowedOriginHeader(req.headers.origin) ||
      !isAllowedLoopbackHostHeader(req.headers.host, this.boundPort)
    ) {
      this.sendJsonResponse(res, 403, { ok: false, error: "Disallowed Origin or Host header." });
      return;
    }
    if (!verifyBearerToken(req.headers.authorization, this.token)) {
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

      if (method === "POST" && pathname === "/v1/run-tests") {
        const body = await this.readJsonBody(req);
        const workspace = typeof body["workspace"] === "string" ? body["workspace"] : "";
        if (!workspace.trim()) {
          this.sendJsonResponse(res, 400, { ok: false, error: "workspace is required." });
          return;
        }
        const result = await this.runTests({
          workspace,
          ...(typeof body["target"] === "string" ? { target: body["target"] } : {}),
          ...(typeof body["filter"] === "string" ? { filter: body["filter"] } : {}),
          ...(typeof body["command"] === "string" ? { command: body["command"] } : {}),
          ...(typeof body["timeoutMs"] === "number" ? { timeoutMs: body["timeoutMs"] } : {}),
        });
        this.sendJsonResponse(res, 200, result as unknown as Record<string, unknown>);
        return;
      }

      this.sendJsonResponse(res, 404, { ok: false, error: "Not found." });
    } catch (err) {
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
      hasDisallowedOriginHeader(req.headers.origin) ||
      !isAllowedLoopbackHostHeader(req.headers.host, this.boundPort)
    ) {
      reject(403, "Forbidden");
      return;
    }
    if (!verifyBearerToken(req.headers.authorization, this.token)) {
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

    const session: IdeClientSession = {
      sessionId,
      socket,
      clientId: sessionId,
      ide: "unknown",
      protocolVersion: IDE_BRIDGE_PROTOCOL_VERSION,
      workspaces: [],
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
        for (const pending of pendingRpc.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error("IDE session closed."));
        }
        pendingRpc.clear();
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
    socket.on("close", () => {
      this.sessions.delete(sessionId);
      for (const pending of session.pendingRpc.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error("IDE session disconnected."));
      }
      session.pendingRpc.clear();
    });
    socket.on("error", () => {
      this.sessions.delete(sessionId);
    });

    if (head.length > 0) {
      processChunk(head);
    }
  }

  private sanitizeWorkspaceList(raw: unknown): string[] {
    if (!Array.isArray(raw)) return [];
    const valid: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string" || !item.trim()) continue;
      try {
        valid.push(canonicalizeWorkspaceDir(item));
      } catch {
        // ignore invalid or non-existent workspace entries
      }
    }
    return [...new Set(valid)];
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
        session.workspaces = this.sanitizeWorkspaceList(params["workspaces"]);
        session.capabilities.clear();
        if (Array.isArray(params["capabilities"])) {
          for (const cap of params["capabilities"]) {
            if (typeof cap === "string" && cap.trim()) session.capabilities.add(cap.trim());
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
        break;
      }
      case "ide/workspacesChanged": {
        session.workspaces = this.sanitizeWorkspaceList(params["workspaces"]);
        break;
      }
      case "ide/diagnosticsChanged": {
        const fullSync = params["fullSync"] === true;
        const list = Array.isArray(params["diagnostics"])
          ? params["diagnostics"]
              .map(normalizeDiagnostic)
              .filter((d): d is IdeDiagnostic => d !== null)
          : [];
        if (fullSync) {
          session.diagnosticsByFile.clear();
          for (const diag of list) {
            const key = normalizeCompare(diag.file);
            const bucket = session.diagnosticsByFile.get(key) ?? [];
            bucket.push(diag);
            session.diagnosticsByFile.set(key, bucket);
          }
        } else if (typeof params["file"] === "string" && params["file"].trim()) {
          const key = normalizeCompare(params["file"].trim());
          if (list.length === 0) session.diagnosticsByFile.delete(key);
          else session.diagnosticsByFile.set(key, list);
        }
        break;
      }
      case "ide/cursorChanged": {
        session.lastCursor = normalizeCursorContext(params["cursor"]);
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

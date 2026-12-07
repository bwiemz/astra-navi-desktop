import { execFile, spawn, type ExecException } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync, statSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, normalize, parse, posix, resolve, sep, win32 } from "node:path";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import type { PolicyContext } from "./permissions.ts";
import {
  classifyPluginNetLocality,
  isDeclaredPluginDestination,
  judgeResolvedPluginDestination,
  normalizeNetHost,
  PLUGIN_NET_WEB_PORTS,
  type PluginNetBrokerEvent,
  type PluginNetDestination,
} from "./pluginNetBroker.ts";
import type { PluginManifest, PluginPermissionScope } from "./pluginSdk.ts";
import { isInside, isPrivatePath, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  ASTRA_WASM_PROTOCOL_VERSION,
  createUnavailableWasmtimeProbeStatus,
  MIN_WASMTIME_WASI03_MAJOR,
  type WasmtimeProbeStatus,
} from "../shared/wasmPluginSandbox.ts";

/**
 * Cross-platform WebAssembly plugin host powered by Wasmtime 46+ (WASI 0.3 / Component Model).
 *
 * Security invariants (fail-closed, zero ambient authority):
 * 1. Binary discovery: uses `execFile` / `spawn` (never shell interpolation) against a checked
 *    absolute local path (`ASTRA_NAVI_WASMTIME_BIN`, user-local `~/.wasmtime/bin`, or checked
 *    local `PATH` entries), rejecting relative/UNC paths and refusing Wasmtime < 46.
 * 2. Capability mirroring:
 *    - Zero permissions => zero `--dir` preopens, `-S inherit-env=n`, `-S inherit-network=n`,
 *      `-S allow-ip-name-lookup=n`, `-S tcp=n`, `-S udp=n`, `-S http=n`, `-S tls=n`,
 *      `-S nn=n`, `-S config=n`, `-S keyvalue=n`.
 *    - `read_workspace` (without `write_workspace`) => materialized read-only,
 *      `ExclusionPolicy`- and `isPrivatePath`-filtered shadow staging directory (`0o444` files,
 *      `0o555` POSIX dirs) mounted at `/workspace` (and `/roots/<n>`), guaranteeing real host
 *      workspace files can never be mutated even though stock `wasmtime run --dir` opens
 *      descriptors read-write.
 *    - `write_workspace` => canonicalized, `ExclusionPolicy`- and `privateDirs`-checked preopen
 *      mounted at `/workspace` (never filesystem roots, `$HOME`, `dataDir`, or sensitive paths).
 *    - `connect_mcp` / `read_web` => raw WASI sockets and WASI HTTP remain strictly disabled;
 *      approved HTTP calls are mediated over NDJSON stdio (`host_http`) through Astra's host
 *      broker enforcing `judgeResolvedPluginDestination` (SSRF, link-local/metadata, private-IP,
 *      reserved Astra loopback ports, offline `holdRemote`, secret-bound `onlyDestinations`,
 *      DNS-pinned sockets, no unvalidated redirects, strict response byte/request caps).
 * 3. Resource & output caps: deterministic Wasmtime fuel (`-W fuel=N`), linear memory cap
 *    (`-W max-memory-size=N -W trap-on-grow-failure=y`), stack/table/instance caps, Wasmtime
 *    epoch timeout (`-W timeout=Nms`) + host wall-clock kill timer, and strict stdout/stderr
 *    byte caps.
 */

export const MAX_WASM_PLUGIN_BYTES = 8 * 1024 * 1024;
export const DEFAULT_WASM_FUEL = 500_000_000;
export const MIN_WASM_FUEL = 10_000;
export const MAX_WASM_FUEL = 5_000_000_000;
export const DEFAULT_WASM_MEMORY_MB = 64;
export const MAX_WASM_MEMORY_MB = 512;
export const DEFAULT_WASM_TIMEOUT_MS = 5_000;
export const MAX_WASM_TIMEOUT_MS = 30_000;
export const DEFAULT_WASM_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WASM_MAX_STDERR_BYTES = 512 * 1024;
const WASMTIME_PROBE_TIMEOUT_MS = 5_000;

/** Shadow read-only staging budgets so huge repos cannot stall a single plugin call. */
const DEFAULT_RO_STAGE_MAX_FILES = 2_000;
const DEFAULT_RO_STAGE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const DEFAULT_RO_STAGE_MAX_FILE_BYTES = 4 * 1024 * 1024;
const DEFAULT_RO_STAGE_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "target",
  "__pycache__",
  ".next",
  ".nuxt",
  "dist",
  "out",
]);

/** Host-mediated HTTP caps per plugin invocation. */
const DEFAULT_HOST_HTTP_MAX_REQUESTS = 16;
const DEFAULT_HOST_HTTP_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_HOST_HTTP_MAX_REQUEST_BODY_BYTES = 1 * 1024 * 1024;
const DEFAULT_HOST_HTTP_TIMEOUT_MS = 8_000;
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

export type WasmBinaryFormat = "component" | "core-module";

export interface WasmBinaryInspection {
  ok: true;
  format: WasmBinaryFormat;
  byteLength: number;
}

export interface WasmBinaryInspectionFailure {
  ok: false;
  reason: string;
}

/**
 * Verifies the 8-byte WebAssembly binary header (`\0asm` + version/layer).
 * - Core module: `00 61 73 6d 01 00 00 00`
 * - Component Model (WASI 0.2 / 0.3): `00 61 73 6d <version u16le> 01 00` (e.g. `0d 00 01 00`)
 */
export function inspectWasmBinary(
  bytes: Uint8Array,
): WasmBinaryInspection | WasmBinaryInspectionFailure {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 8) {
    return {
      ok: false,
      reason: "WebAssembly plugin binary is empty or shorter than the 8-byte WASM header.",
    };
  }
  if (bytes.byteLength > MAX_WASM_PLUGIN_BYTES) {
    return {
      ok: false,
      reason: `WebAssembly plugin binary exceeds maximum size (${bytes.byteLength} > ${MAX_WASM_PLUGIN_BYTES} bytes).`,
    };
  }
  if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    return {
      ok: false,
      reason: "WebAssembly plugin entry does not start with valid \\0asm magic bytes.",
    };
  }
  const versionLo = bytes[4] ?? 0;
  const versionHi = bytes[5] ?? 0;
  const layerLo = bytes[6] ?? 0;
  const layerHi = bytes[7] ?? 0;
  if (layerLo === 0x01 && layerHi === 0x00) {
    return { ok: true, format: "component", byteLength: bytes.byteLength };
  }
  if (versionLo === 0x01 && versionHi === 0x00 && layerLo === 0x00 && layerHi === 0x00) {
    return { ok: true, format: "core-module", byteLength: bytes.byteLength };
  }
  return {
    ok: false,
    reason: `Unsupported WebAssembly binary header version/layer (${versionLo}.${versionHi}/${layerLo}.${layerHi}).`,
  };
}

export interface ParsedWasmtimeVersion {
  version: string;
  major: number;
  minor: number;
  patch: number;
}

/** Parses `wasmtime 51.0.1 (af889753a 2026-12-04)` or `wasmtime-cli 46.0.0`. */
export function parseWasmtimeVersion(output: string): ParsedWasmtimeVersion | null {
  const match = /\bwasmtime(?:-[a-z]+)?\s+v?(\d+)\.(\d+)\.(\d+)/i.exec(output);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  return {
    version: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
  };
}

export type WasmtimeProbeExecFn = (
  file: string,
  args: readonly string[],
  options: { env: Record<string, string>; timeout: number; windowsHide: boolean },
  callback: (error: ExecException | null, stdout: string, stderr: string) => void,
) => unknown;

export interface ResolveWasmtimeOptions {
  platform?: NodeJS.Platform;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  explicitBinaryPath?: string;
  /** Test hook replacing filesystem regular-file existence check. */
  isRegularFile?: (candidate: string) => boolean;
}

function isUncOrNetworkPath(candidate: string): boolean {
  return isNetworkPath(candidate) || /^(?:\\\\|\/\/)[^\\/\s]/.test(candidate);
}

function isAbsoluteForPlatform(candidate: string, platform: NodeJS.Platform): boolean {
  if (!candidate || candidate.includes("\0")) return false;
  if (isUncOrNetworkPath(candidate)) return false;
  return platform === "win32" ? win32.isAbsolute(candidate) : isAbsolute(candidate);
}

function defaultIsRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : join(...parts);
}

/**
 * Resolves a local `wasmtime` / `wasmtime.exe` binary from checked paths only.
 * Rejects UNC/network paths, relative paths, and control characters.
 * When `explicitBinaryPath` or `ASTRA_NAVI_WASMTIME_BIN` is set, fails closed if invalid
 * instead of silently falling back to `PATH`.
 */
export function resolveWasmtimeBinary(
  options: ResolveWasmtimeOptions = {},
): { ok: true; binaryPath: string } | { ok: false; reason: string } {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const checkFile = options.isRegularFile ?? defaultIsRegularFile;
  const exeName = platform === "win32" ? "wasmtime.exe" : "wasmtime";

  const pinnedRaw = (options.explicitBinaryPath ?? env["ASTRA_NAVI_WASMTIME_BIN"] ?? "").trim();
  if (pinnedRaw) {
    if (isUncOrNetworkPath(pinnedRaw)) {
      return {
        ok: false,
        reason: `Refused Wasmtime binary on a network/UNC path ("${pinnedRaw}").`,
      };
    }
    if (!isAbsoluteForPlatform(pinnedRaw, platform)) {
      return {
        ok: false,
        reason: `ASTRA_NAVI_WASMTIME_BIN must be an absolute local path (got "${pinnedRaw}").`,
      };
    }
    if (!checkFile(pinnedRaw)) {
      return {
        ok: false,
        reason: `Configured Wasmtime binary was not found at "${pinnedRaw}".`,
      };
    }
    return { ok: true, binaryPath: pinnedRaw };
  }

  const candidates: string[] = [];
  const pushCandidate = (candidate: string | null | undefined): void => {
    if (!candidate) return;
    if (!isAbsoluteForPlatform(candidate, platform)) return;
    if (!candidates.includes(candidate)) candidates.push(candidate);
  };

  const home =
    options.homeDir?.trim() ||
    (platform === "win32" ? env["USERPROFILE"]?.trim() : env["HOME"]?.trim()) ||
    env["HOME"]?.trim() ||
    homedir();

  if (platform === "win32") {
    if (home) {
      pushCandidate(joinForPlatform("win32", home, ".wasmtime", "bin", exeName));
    }
    const localAppData = env["LOCALAPPDATA"]?.trim();
    if (localAppData) {
      pushCandidate(joinForPlatform("win32", localAppData, "Programs", "wasmtime", exeName));
      pushCandidate(joinForPlatform("win32", localAppData, "wasmtime", "bin", exeName));
    }
    const programFiles = env["ProgramFiles"]?.trim();
    if (programFiles) {
      pushCandidate(joinForPlatform("win32", programFiles, "Wasmtime", "bin", exeName));
      pushCandidate(joinForPlatform("win32", programFiles, "Wasmtime", exeName));
    }
  } else {
    if (home) {
      pushCandidate(joinForPlatform(platform, home, ".wasmtime", "bin", exeName));
      pushCandidate(joinForPlatform(platform, home, ".local", "bin", exeName));
    }
    if (platform === "darwin") {
      pushCandidate("/opt/homebrew/bin/wasmtime");
    }
    pushCandidate("/usr/local/bin/wasmtime");
    pushCandidate("/usr/bin/wasmtime");
  }

  const rawPath = env["PATH"] ?? env["Path"] ?? "";
  const pathSep = platform === "win32" ? ";" : ":";
  for (const rawEntry of rawPath.split(pathSep)) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || dir === ".") continue;
    if (!isAbsoluteForPlatform(dir, platform)) continue;
    pushCandidate(joinForPlatform(platform, dir, exeName));
  }

  for (const candidate of candidates) {
    if (checkFile(candidate)) {
      return { ok: true, binaryPath: candidate };
    }
  }

  return {
    ok: false,
    reason: `Wasmtime ${MIN_WASMTIME_WASI03_MAJOR}+ (${exeName}) is not installed or not on PATH. Install from https://wasmtime.dev/ or set ASTRA_NAVI_WASMTIME_BIN.`,
  };
}

/**
 * Minimal scrubbed environment for spawning the Wasmtime host process.
 * Strips API keys, passphrases, cloud credentials, and loader hijack vars.
 * The WASM guest itself receives ZERO environment variables (`-S inherit-env=n`).
 */
export function buildCleanWasmHostEnv(
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (platform === "win32") {
    for (const key of ["SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATHEXT"]) {
      const val = env[key];
      if (typeof val === "string" && val.length > 0 && !isUncOrNetworkPath(val)) {
        out[key] = val;
      }
    }
    out["NoDefaultCurrentDirectoryInExePath"] = "1";
    return out;
  }
  out["PATH"] = "/usr/local/bin:/usr/bin:/bin";
  out["LANG"] = "C.UTF-8";
  out["LC_ALL"] = "C.UTF-8";
  const tmpVal = env["TMPDIR"];
  if (typeof tmpVal === "string" && isAbsolute(tmpVal) && !tmpVal.includes("\0")) {
    out["TMPDIR"] = tmpVal;
  }
  return out;
}

const probeCache = new Map<string, WasmtimeProbeStatus>();

export function resetWasmtimeProbeCacheForTest(): void {
  probeCache.clear();
}

export interface ProbeWasmtimeOptions extends ResolveWasmtimeOptions {
  runExecFile?: WasmtimeProbeExecFn;
  bypassCache?: boolean;
}

/**
 * Probes for a local Wasmtime 46+ binary and verifies WASI 0.3 readiness.
 */
export async function probeWasmtime(
  options: ProbeWasmtimeOptions = {},
): Promise<WasmtimeProbeStatus> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pinned = (options.explicitBinaryPath ?? env["ASTRA_NAVI_WASMTIME_BIN"] ?? "").trim();
  const cacheKey = `${platform}::${pinned}`;
  const useCache =
    !options.bypassCache &&
    options.runExecFile === undefined &&
    options.isRegularFile === undefined &&
    options.env === undefined &&
    options.homeDir === undefined;
  if (useCache) {
    const cached = probeCache.get(cacheKey);
    if (cached) return cached;
  }

  const resolved = resolveWasmtimeBinary(options);
  if (!resolved.ok) {
    const status = createUnavailableWasmtimeProbeStatus(resolved.reason);
    if (useCache) probeCache.set(cacheKey, status);
    return status;
  }

  const runExec: WasmtimeProbeExecFn =
    options.runExecFile ??
    ((file, args, opts, cb) => {
      execFile(file, [...args], opts, cb);
    });

  const result = await new Promise<{
    error: ExecException | null;
    stdout: string;
    stderr: string;
  }>((resolveRun) => {
    try {
      runExec(
        resolved.binaryPath,
        ["--version"],
        {
          env: buildCleanWasmHostEnv(platform, env),
          timeout: WASMTIME_PROBE_TIMEOUT_MS,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          resolveRun({ error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    } catch (error) {
      resolveRun({
        error: error as ExecException,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      });
    }
  });

  if (result.error) {
    const detail = withoutSecrets(
      (result.stderr || result.error.message || "failed to run wasmtime --version").trim(),
    );
    const status = createUnavailableWasmtimeProbeStatus(
      `Wasmtime binary at "${resolved.binaryPath}" could not be executed: ${detail}`,
      { binaryPath: resolved.binaryPath },
    );
    if (useCache) probeCache.set(cacheKey, status);
    return status;
  }

  const parsed = parseWasmtimeVersion(`${result.stdout}\n${result.stderr}`);
  if (!parsed) {
    const status = createUnavailableWasmtimeProbeStatus(
      `Could not parse Wasmtime version from "${resolved.binaryPath} --version".`,
      { binaryPath: resolved.binaryPath },
    );
    if (useCache) probeCache.set(cacheKey, status);
    return status;
  }

  const wasi03Supported = parsed.major >= MIN_WASMTIME_WASI03_MAJOR;
  const status: WasmtimeProbeStatus = {
    available: wasi03Supported,
    binaryPath: resolved.binaryPath,
    version: parsed.version,
    majorVersion: parsed.major,
    wasi03Supported,
    reason: wasi03Supported
      ? null
      : `Wasmtime ${parsed.version} is too old for WASI 0.3 plugins (Wasmtime ${MIN_WASMTIME_WASI03_MAJOR}+ is required).`,
    checkedAt: new Date().toISOString(),
  };
  if (useCache) probeCache.set(cacheKey, status);
  return status;
}

export interface WasmPreopenMount {
  hostPath: string;
  guestPath: string;
  readOnly: boolean;
}

export interface BuildWasmtimeRunArgsOptions {
  wasmFilePath: string;
  preopens: readonly WasmPreopenMount[];
  fuel: number;
  memoryBytes: number;
  timeoutMs: number;
  maxWasmStackBytes?: number;
  maxResources?: number;
  maxIoSizeBytes?: number;
  maxComponentHandles?: number;
}

/**
 * Builds deterministic, fail-closed `wasmtime run` CLI arguments for Wasmtime 46+ (WASI 0.3).
 *
 * Notice raw WASI networking (`inherit-network`, `allow-ip-name-lookup`, `tcp`, `udp`, `http`,
 * `tls`) and host environment inheritance (`inherit-env`) are ALWAYS disabled.
 */
export function buildWasmtimeRunArgs(options: BuildWasmtimeRunArgsOptions): string[] {
  const fuel = Math.max(MIN_WASM_FUEL, Math.min(MAX_WASM_FUEL, Math.trunc(options.fuel)));
  const memoryBytes = Math.max(
    4 * 1024 * 1024,
    Math.min(MAX_WASM_MEMORY_MB * 1024 * 1024, Math.trunc(options.memoryBytes)),
  );
  const timeoutMs = Math.max(
    100,
    Math.min(MAX_WASM_TIMEOUT_MS, Math.trunc(options.timeoutMs)),
  );
  const stackBytes = Math.max(
    256 * 1024,
    Math.min(8 * 1024 * 1024, Math.trunc(options.maxWasmStackBytes ?? 2 * 1024 * 1024)),
  );
  const maxResources = Math.max(64, Math.min(4096, Math.trunc(options.maxResources ?? 512)));
  const maxIoSize = Math.max(
    64 * 1024,
    Math.min(8 * 1024 * 1024, Math.trunc(options.maxIoSizeBytes ?? 2 * 1024 * 1024)),
  );
  const maxHandles = Math.max(
    256,
    Math.min(16384, Math.trunc(options.maxComponentHandles ?? 4096)),
  );

  const args: string[] = [
    "run",
    // WASI 0.3 + CLI stdio only; zero ambient authority.
    "-S",
    "cli=y",
    "-S",
    "p3=y",
    "-S",
    "inherit-env=n",
    "-S",
    "inherit-network=n",
    "-S",
    "allow-ip-name-lookup=n",
    "-S",
    "tcp=n",
    "-S",
    "udp=n",
    "-S",
    "http=n",
    "-S",
    "tls=n",
    "-S",
    "nn=n",
    "-S",
    "config=n",
    "-S",
    "keyvalue=n",
    "-S",
    `max-resources=${maxResources}`,
    "-S",
    `max-io-size=${maxIoSize}`,
    "-S",
    `max-component-handles=${maxHandles}`,
    // Component Model + WASI 0.3 async + deterministic resource bounds.
    "-W",
    "component-model=y",
    "-W",
    "component-model-async=y",
    "-W",
    `fuel=${fuel}`,
    "-W",
    `max-memory-size=${memoryBytes}`,
    "-W",
    `max-wasm-stack=${stackBytes}`,
    "-W",
    "max-instances=32",
    "-W",
    "max-tables=32",
    "-W",
    "max-memories=8",
    "-W",
    "trap-on-grow-failure=y",
    "-W",
    `timeout=${timeoutMs}ms`,
  ];

  for (const mount of options.preopens) {
    if (
      !mount.hostPath ||
      mount.hostPath.includes("::") ||
      mount.hostPath.includes("\0") ||
      !mount.guestPath ||
      !mount.guestPath.startsWith("/") ||
      mount.guestPath.includes("::") ||
      mount.guestPath.includes("..") ||
      mount.guestPath.includes("\0")
    ) {
      throw new Error(`Refused unsafe Wasmtime preopen mapping ("${mount.guestPath}").`);
    }
    args.push("--dir", `${mount.hostPath}::${mount.guestPath}`);
  }

  args.push("--", options.wasmFilePath);
  return args;
}

function isInsidePrivateDir(targetPath: string, context: PolicyContext): boolean {
  return (context.privateDirs ?? []).some(
    (dir) => typeof dir === "string" && dir.trim().length > 1 && isInside(targetPath, dir),
  );
}

function isFilesystemRoot(targetPath: string): boolean {
  const normalized = resolve(targetPath);
  const parsed = parse(normalized);
  return normalized === parsed.root;
}

function isExcludedOrPrivate(
  candidatePath: string,
  policyContext: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
): boolean {
  if (isUncOrNetworkPath(candidatePath)) return true;
  if (isPrivatePath(candidatePath, policyContext)) return true;
  if (isSensitivePath(candidatePath)) return true;
  if (isInsidePrivateDir(candidatePath, policyContext)) return true;
  if (exclusionPolicy && exclusionPolicy.isExcluded({ path: candidatePath })) return true;
  return false;
}

/**
 * Validates and canonicalizes a host root directory before preopening it into Wasmtime.
 * Refuses UNC/network paths, filesystem roots, `$HOME` itself, private/sensitive paths,
 * `dataDir` (`privateDirs`), `ExclusionPolicy` matches, and paths containing `::`.
 */
export async function validateWasmPreopenRoot(
  rawRoot: string,
  policyContext: PolicyContext,
  exclusionPolicy?: ExclusionPolicy,
): Promise<{ ok: true; realPath: string } | { ok: false; reason: string }> {
  const trimmed = rawRoot.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.includes("::")) {
    return { ok: false, reason: `Refused unsafe plugin root path "${trimmed}".` };
  }
  if (isUncOrNetworkPath(trimmed)) {
    return { ok: false, reason: `Refused network/UNC plugin root path "${trimmed}".` };
  }
  const resolved = resolve(trimmed);
  if (isFilesystemRoot(resolved)) {
    return { ok: false, reason: `Refused mounting filesystem root "${resolved}" into WASM sandbox.` };
  }
  let real: string;
  try {
    real = await realpath(resolved);
  } catch {
    return { ok: false, reason: `Plugin root path "${trimmed}" does not exist.` };
  }
  if (real.includes("::") || isUncOrNetworkPath(real) || isFilesystemRoot(real)) {
    return { ok: false, reason: `Refused canonicalized plugin root "${real}".` };
  }
  const policyHome = policyContext.home;
  const home = policyHome ? await realpath(policyHome).catch(() => resolve(policyHome)) : null;
  if (home && (real === home || resolved === home)) {
    return { ok: false, reason: "Refused mounting user home directory directly into WASM sandbox." };
  }
  const info = await stat(real).catch(() => null);
  if (!info || !info.isDirectory()) {
    return { ok: false, reason: `Plugin root path "${trimmed}" is not a directory.` };
  }
  if (
    isExcludedOrPrivate(trimmed, policyContext, exclusionPolicy) ||
    isExcludedOrPrivate(resolved, policyContext, exclusionPolicy) ||
    isExcludedOrPrivate(real, policyContext, exclusionPolicy)
  ) {
    return { ok: false, reason: `Refused private or excluded plugin root "${trimmed}".` };
  }
  return { ok: true, realPath: real };
}

/**
 * Collects relative candidate file paths mentioned in tool input (e.g. `input.path`, `input.file`)
 * so that even in a large repository, explicitly requested safe files are staged first.
 */
function extractRequestedRelativePaths(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const key of ["path", "file", "filePath", "relativePath", "target"]) {
    const val = input[key];
    if (typeof val !== "string") continue;
    const trimmed = val.trim().replace(/^\/workspace\/?/, "").replace(/^\/+/, "");
    if (!trimmed || trimmed.includes("\0") || trimmed.includes("..")) continue;
    out.push(trimmed);
  }
  return out;
}

interface ShadowStageState {
  filesCopied: number;
  bytesCopied: number;
  stagedDirs: string[];
  stagedFiles: string[];
}

async function stageSingleFileIfSafe(
  realRoot: string,
  relPath: string,
  destRoot: string,
  policyContext: PolicyContext,
  exclusionPolicy: ExclusionPolicy | undefined,
  state: ShadowStageState,
  maxFiles: number,
  maxTotalBytes: number,
  maxFileBytes: number,
): Promise<void> {
  if (state.filesCopied >= maxFiles || state.bytesCopied >= maxTotalBytes) return;
  const cleanRel = normalize(relPath).replace(/^[/\\]+/, "");
  if (!cleanRel || cleanRel === "." || cleanRel.startsWith("..") || cleanRel.includes(`..${sep}`)) {
    return;
  }
  const candidate = resolve(realRoot, cleanRel);
  if (!isInside(candidate, realRoot)) return;
  const lst = await lstat(candidate).catch(() => null);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return;
  const realFile = await realpath(candidate).catch(() => null);
  if (!realFile || !isInside(realFile, realRoot)) return;
  if (
    isExcludedOrPrivate(candidate, policyContext, exclusionPolicy) ||
    isExcludedOrPrivate(realFile, policyContext, exclusionPolicy) ||
    isSensitivePath(cleanRel)
  ) {
    return;
  }
  if (lst.size > maxFileBytes || state.bytesCopied + lst.size > maxTotalBytes) return;

  const destFile = join(destRoot, cleanRel);
  if (!isInside(destFile, destRoot)) return;
  if (existsSync(destFile)) return;
  const parentDir = dirname(destFile);
  await mkdir(parentDir, { recursive: true, mode: 0o700 });
  if (!state.stagedDirs.includes(parentDir)) state.stagedDirs.push(parentDir);
  await copyFile(realFile, destFile);
  state.stagedFiles.push(destFile);
  state.filesCopied += 1;
  state.bytesCopied += lst.size;
}

/**
 * Materializes a per-run read-only shadow snapshot of an approved host root.
 *
 * Why: stock `wasmtime run --dir` mounts directories read-write. By copying ONLY safe,
 * non-excluded, non-sensitive, non-symlink-escaping files into an ephemeral staging tree
 * and hardening files to `0o444` (read-only on POSIX and `FILE_ATTRIBUTE_READONLY` on Windows)
 * and POSIX dirs to `0o555`, a `read_workspace`-only WASM plugin gets:
 * 1. Real OS-level `PermissionDenied` on write attempts to existing files.
 * 2. 100% immutability guarantee for the real host workspace on Linux, Windows, and macOS.
 * 3. Defense-in-depth `ExclusionPolicy` + `.env`/key/symlink filtering BEFORE Wasmtime starts.
 */
async function materializeReadOnlyShadow(options: {
  realRoot: string;
  destDir: string;
  policyContext: PolicyContext;
  exclusionPolicy?: ExclusionPolicy;
  priorityRelPaths?: readonly string[];
  platform: NodeJS.Platform;
}): Promise<{ stagedDirs: string[]; stagedFiles: string[] }> {
  await mkdir(options.destDir, { recursive: true, mode: 0o700 });
  const state: ShadowStageState = {
    filesCopied: 0,
    bytesCopied: 0,
    stagedDirs: [options.destDir],
    stagedFiles: [],
  };

  for (const rel of options.priorityRelPaths ?? []) {
    await stageSingleFileIfSafe(
      options.realRoot,
      rel,
      options.destDir,
      options.policyContext,
      options.exclusionPolicy,
      state,
      DEFAULT_RO_STAGE_MAX_FILES,
      DEFAULT_RO_STAGE_MAX_TOTAL_BYTES,
      DEFAULT_RO_STAGE_MAX_FILE_BYTES,
    );
  }

  const walk = async (curHostDir: string, curRel: string, depth: number): Promise<void> => {
    if (depth > 12) return;
    if (
      state.filesCopied >= DEFAULT_RO_STAGE_MAX_FILES ||
      state.bytesCopied >= DEFAULT_RO_STAGE_MAX_TOTAL_BYTES
    ) {
      return;
    }
    const entries = await readdir(curHostDir, { withFileTypes: true }).catch(() => []);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (
        state.filesCopied >= DEFAULT_RO_STAGE_MAX_FILES ||
        state.bytesCopied >= DEFAULT_RO_STAGE_MAX_TOTAL_BYTES
      ) {
        return;
      }
      if (entry.isSymbolicLink()) continue; // Never traverse/stage symlinks into shadow snapshot.
      const nextRel = curRel ? join(curRel, entry.name) : entry.name;
      const nextHost = join(curHostDir, entry.name);
      if (
        isExcludedOrPrivate(nextHost, options.policyContext, options.exclusionPolicy) ||
        isSensitivePath(nextRel)
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        if (DEFAULT_RO_STAGE_SKIP_DIRS.has(entry.name)) continue;
        const realSub = await realpath(nextHost).catch(() => null);
        if (!realSub || !isInside(realSub, options.realRoot)) continue;
        const destSub = join(options.destDir, nextRel);
        await mkdir(destSub, { recursive: true, mode: 0o700 });
        if (!state.stagedDirs.includes(destSub)) state.stagedDirs.push(destSub);
        await walk(realSub, nextRel, depth + 1);
      } else if (entry.isFile()) {
        await stageSingleFileIfSafe(
          options.realRoot,
          nextRel,
          options.destDir,
          options.policyContext,
          options.exclusionPolicy,
          state,
          DEFAULT_RO_STAGE_MAX_FILES,
          DEFAULT_RO_STAGE_MAX_TOTAL_BYTES,
          DEFAULT_RO_STAGE_MAX_FILE_BYTES,
        );
      }
    }
  };

  await walk(options.realRoot, "", 0);

  // Harden staged files read-only (`0o444` sets FILE_ATTRIBUTE_READONLY on Windows too),
  // and lock staged directories `0o555` bottom-up on POSIX so no files can be created/unlinked.
  for (const filePath of state.stagedFiles) {
    await chmod(filePath, 0o444).catch(() => undefined);
  }
  if (options.platform !== "win32") {
    const deepestFirst = [...state.stagedDirs].sort((a, b) => b.length - a.length);
    for (const dirPath of deepestFirst) {
      await chmod(dirPath, 0o555).catch(() => undefined);
    }
  }
  return { stagedDirs: state.stagedDirs, stagedFiles: state.stagedFiles };
}

/** Restores write bits on a staged read-only shadow tree before recursive deletion. */
async function removeHardenedTree(
  rootDir: string,
  stagedDirs: readonly string[],
  stagedFiles: readonly string[],
): Promise<void> {
  const shallowestFirst = [...stagedDirs].sort((a, b) => a.length - b.length);
  for (const dirPath of shallowestFirst) {
    await chmod(dirPath, 0o700).catch(() => undefined);
  }
  for (const filePath of stagedFiles) {
    await chmod(filePath, 0o600).catch(() => undefined);
  }
  await rm(rootDir, { recursive: true, force: true }).catch(() => undefined);
}

interface HostHttpFrameRequest {
  protocol?: string;
  kind: "host_http";
  id: string;
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

interface HostHttpFrameResponse {
  protocol: typeof ASTRA_WASM_PROTOCOL_VERSION;
  kind: "host_http_result";
  id: string;
  ok: boolean;
  blocked?: boolean;
  status?: number;
  headers?: Record<string, string>;
  body?: string;
  error?: string;
}

export interface WasmHostHttpPolicy {
  declaresNetwork: boolean;
  destinations: readonly PluginNetDestination[];
  allowPublicWeb: boolean;
  holdRemote?: {
    reason: string;
    destinations: readonly PluginNetDestination[];
    publicWeb: boolean;
  } | null;
  reservedLoopbackPorts: readonly number[];
  resolveHost?: (host: string) => Promise<string[]>;
  maxRequests?: number;
  maxResponseBytes?: number;
  events: PluginNetBrokerEvent[];
}

async function defaultResolveHost(host: string): Promise<string[]> {
  if (isIP(host) !== 0) return [host];
  const entries = await lookup(host, { all: true, verbatim: true });
  return entries.map((e) => e.address);
}

/**
 * Evaluates and executes one host-mediated HTTP request for a WASM plugin.
 * Mirrors `PluginNetBroker` exactly: zero raw WASI sockets, strict allowlist,
 * SSRF/private-IP/link-local/metadata blocking, reserved Astra port blocking,
 * offline hold, DNS-pinned sockets, no unvalidated redirects, and byte caps.
 */
export async function executeMediatedWasmHttp(
  req: HostHttpFrameRequest,
  policy: WasmHostHttpPolicy,
  state: { count: number },
  signal?: AbortSignal,
): Promise<HostHttpFrameResponse> {
  const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "req";
  const fail = (error: string, blocked = false): HostHttpFrameResponse => ({
    protocol: ASTRA_WASM_PROTOCOL_VERSION,
    kind: "host_http_result",
    id,
    ok: false,
    ...(blocked ? { blocked: true } : {}),
    error: withoutSecrets(error),
  });

  if (!policy.declaresNetwork) {
    policy.events.push({
      host: "denied",
      port: 0,
      allowed: false,
      reason: "Plugin did not declare network access.",
    });
    return fail("Plugin network access denied: this plugin did not declare network access.", true);
  }

  const maxRequests = policy.maxRequests ?? DEFAULT_HOST_HTTP_MAX_REQUESTS;
  if (state.count >= maxRequests) {
    return fail(`Plugin HTTP request limit reached (${maxRequests} requests per run).`, true);
  }
  state.count += 1;

  const method = String(req.method ?? "GET").trim().toUpperCase();
  if (!ALLOWED_HTTP_METHODS.has(method)) {
    return fail(`Unsupported HTTP method "${method}".`, true);
  }

  let url: URL;
  try {
    url = new URL(String(req.url ?? ""));
  } catch {
    return fail("Invalid HTTP URL.", true);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return fail(`Unsupported URL scheme "${url.protocol}".`, true);
  }
  if (url.username || url.password) {
    return fail("Embedded URL credentials are not allowed.", true);
  }

  const host = normalizeNetHost(url.hostname);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return fail("Invalid destination host or port.", true);
  }

  const matchedDeclared = policy.destinations.find(
    (d) =>
      d.port === port &&
      (d.host === host ||
        (d.host === "localhost" && host === "127.0.0.1") ||
        (d.host === "127.0.0.1" && host === "localhost")),
  );
  const allowViaWeb = !matchedDeclared && policy.allowPublicWeb && PLUGIN_NET_WEB_PORTS.includes(port);

  if (!matchedDeclared && !allowViaWeb) {
    const held = policy.holdRemote;
    if (
      held &&
      (isDeclaredPluginDestination(held.destinations, host, port) ||
        (held.publicWeb && PLUGIN_NET_WEB_PORTS.includes(port)))
    ) {
      policy.events.push({ host, port, allowed: false, reason: held.reason });
      return fail(`Plugin network access denied: ${host}:${port} waits. ${held.reason}`, true);
    }
    const reason = `${host}:${port} is not a destination this plugin declared.`;
    policy.events.push({ host, port, allowed: false, reason });
    return fail(`Plugin network access denied: ${reason}`, true);
  }

  const resolver = policy.resolveHost ?? defaultResolveHost;
  let addresses: string[];
  try {
    addresses = await resolver(host);
  } catch {
    const reason = `Could not resolve ${host}.`;
    policy.events.push({ host, port, allowed: false, reason });
    return fail(reason, true);
  }

  const decision = judgeResolvedPluginDestination({
    host,
    port,
    addresses,
    origin: matchedDeclared?.origin ?? "plugin",
    web: allowViaWeb,
    locality: matchedDeclared?.locality ?? classifyPluginNetLocality(host),
    reservedLoopbackPorts: policy.reservedLoopbackPorts,
  });

  if (!decision.ok) {
    policy.events.push({ host, port, allowed: false, reason: decision.reason });
    return fail(`Plugin network access denied: ${decision.reason}`, true);
  }

  policy.events.push({ host, port, allowed: true });

  const bodyBuf = typeof req.body === "string" ? Buffer.from(req.body, "utf8") : null;
  if (bodyBuf && bodyBuf.byteLength > DEFAULT_HOST_HTTP_MAX_REQUEST_BODY_BYTES) {
    return fail("Plugin HTTP request body exceeds 1 MiB limit.", true);
  }

  const safeHeaders: Record<string, string> = {};
  if (req.headers && typeof req.headers === "object") {
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v !== "string") continue;
      if (/[\r\n\0]/.test(k) || /[\r\n\0]/.test(v)) continue;
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "connection" || lower === "transfer-encoding") continue;
      safeHeaders[k] = v;
    }
  }
  if (bodyBuf && !Object.keys(safeHeaders).some((k) => k.toLowerCase() === "content-length")) {
    safeHeaders["content-length"] = String(bodyBuf.byteLength);
  }

  const maxRespBytes = policy.maxResponseBytes ?? DEFAULT_HOST_HTTP_MAX_RESPONSE_BYTES;
  const reqTimeoutMs = Math.max(
    250,
    Math.min(DEFAULT_HOST_HTTP_TIMEOUT_MS, Math.trunc(req.timeoutMs ?? DEFAULT_HOST_HTTP_TIMEOUT_MS)),
  );
  const pinnedIp = decision.address;
  const pinnedFamily = isIP(pinnedIp) === 6 ? 6 : 4;
  const reqFn = url.protocol === "https:" ? httpsRequest : httpRequest;

  return new Promise<HostHttpFrameResponse>((resolveHttp) => {
    let settled = false;
    const done = (res: HostHttpFrameResponse): void => {
      if (settled) return;
      settled = true;
      resolveHttp(res);
    };

    const clientReq = reqFn(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port,
        path: `${url.pathname}${url.search}`,
        method,
        headers: safeHeaders,
        timeout: reqTimeoutMs,
        // Pin DNS resolution to the exact validated IP (eliminates DNS rebinding).
        lookup: ((_h: string, opts: unknown, cb?: unknown) => {
          const callback = (typeof opts === "function" ? opts : cb) as (
            err: NodeJS.ErrnoException | null,
            address: string | Array<{ address: string; family: number }>,
            family?: number,
          ) => void;
          const allRequested =
            typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all === true;
          if (allRequested) {
            callback(null, [{ address: pinnedIp, family: pinnedFamily }]);
          } else {
            callback(null, pinnedIp, pinnedFamily);
          }
        }) as never,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxRespBytes) {
            res.destroy();
            done(fail(`Plugin HTTP response exceeded ${maxRespBytes} byte limit.`, true));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const respHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") respHeaders[k] = v;
            else if (Array.isArray(v)) respHeaders[k] = v.join(", ");
          }
          done({
            protocol: ASTRA_WASM_PROTOCOL_VERSION,
            kind: "host_http_result",
            id,
            ok: true,
            status: res.statusCode ?? 0,
            headers: respHeaders,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (err) => done(fail(err.message)));
      },
    );

    const onAbort = (): void => {
      clientReq.destroy(new Error("aborted"));
      done(fail("HTTP request cancelled."));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      clientReq.once("close", () => signal.removeEventListener("abort", onAbort));
    }
    clientReq.on("timeout", () => {
      clientReq.destroy(new Error("timeout"));
      done(fail(`HTTP request timed out after ${reqTimeoutMs}ms.`));
    });
    clientReq.on("error", (err) => done(fail(err.message)));
    if (bodyBuf) clientReq.write(bodyBuf);
    clientReq.end();
  });
}

/** Classifies a Wasmtime non-zero exit/stderr caused by deterministic sandbox limits. */
export function describeWasmLimitTrap(
  stderr: string,
  limits: { fuel: number; memoryMb: number; timeoutMs: number },
): { kind: "fuel" | "memory" | "timeout"; reason: string } | null {
  if (/all fuel consumed|out of fuel/i.test(stderr)) {
    return {
      kind: "fuel",
      reason: `Plugin was stopped at its WebAssembly CPU fuel limit (${limits.fuel.toLocaleString("en-US")} instructions).`,
    };
  }
  if (/timed out after deadline|wasm trap:\s*interrupt/i.test(stderr)) {
    return {
      kind: "timeout",
      reason: `Plugin execution timed out after ${limits.timeoutMs}ms.`,
    };
  }
  if (
    /forcing trap when growing memory|out of memory|memory grow|failed to allocate.*memory|stack overflow|wasm trap:\s*call stack exhausted/i.test(
      stderr,
    )
  ) {
    return {
      kind: "memory",
      reason: `Plugin exceeded its WebAssembly memory or stack limit (${limits.memoryMb} MiB).`,
    };
  }
  return null;
}

function scrubUnknown(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[truncated]";
  if (typeof value === "string") return withoutSecrets(value);
  if (Array.isArray(value)) return value.map((item) => scrubUnknown(item, depth + 1));
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubUnknown(v, depth + 1);
    }
    return out;
  }
  return value;
}

export interface WasmPluginExecuteOptions {
  manifest: PluginManifest;
  entryBytes: Uint8Array;
  action: string;
  input: Record<string, unknown>;
  settings: Readonly<Record<string, unknown>>;
  policyContext: PolicyContext;
  exclusionPolicy?: ExclusionPolicy;
  platform: NodeJS.Platform;
  workspaceDir?: string;
  approvedTelemetryDirs?: readonly string[];
  approvedRoots?: readonly string[];
  approvedRenderRoots?: readonly string[];
  destinations: readonly PluginNetDestination[];
  allowPublicWeb: boolean;
  declaresNetwork: boolean;
  holdRemote?: {
    reason: string;
    destinations: readonly PluginNetDestination[];
    publicWeb: boolean;
  } | null;
  reservedLoopbackPorts: readonly number[];
  resolveHost?: (host: string) => Promise<string[]>;
  timeoutMs: number;
  memoryMb: number;
  fuel: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  wasmtimeBin?: string;
  probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  signal?: AbortSignal;
}

export interface WasmPluginExecutionOutcome {
  ok: boolean;
  blocked: boolean;
  timedOut: boolean;
  isolated: boolean;
  sandboxBackend: "wasmtime" | "none";
  result?: unknown;
  output?: unknown;
  stdout?: string;
  stderr?: string;
  reason?: string;
  error?: string;
  cancelled?: boolean;
  netEvents: PluginNetBrokerEvent[];
}

function blockedOutcome(
  reason: string,
  netEvents: PluginNetBrokerEvent[] = [],
): WasmPluginExecutionOutcome {
  const clean = withoutSecrets(reason);
  return {
    ok: false,
    blocked: true,
    timedOut: false,
    isolated: false,
    sandboxBackend: "none",
    reason: clean,
    error: clean,
    netEvents,
  };
}

/**
 * Executes a verified, Ed25519-signed WebAssembly plugin inside Wasmtime 46+ (WASI 0.3).
 */
export async function executeWasmPlugin(
  options: WasmPluginExecuteOptions,
): Promise<WasmPluginExecutionOutcome> {
  const netEvents: PluginNetBrokerEvent[] = [];

  if (options.signal?.aborted) {
    const raw: unknown = options.signal.reason;
    const why = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
    const reason = `Stopped: ${why || "the run was aborted."}`;
    return {
      ok: false,
      blocked: false,
      timedOut: false,
      cancelled: true,
      isolated: false,
      sandboxBackend: "none",
      reason,
      error: reason,
      netEvents,
    };
  }

  const binCheck = inspectWasmBinary(options.entryBytes);
  if (!binCheck.ok) {
    return blockedOutcome(binCheck.reason, netEvents);
  }

  const probe = options.probeWasmtime
    ? await options.probeWasmtime()
    : await probeWasmtime({
        platform: options.platform,
        ...(options.wasmtimeBin ? { explicitBinaryPath: options.wasmtimeBin } : {}),
      });
  if (!probe.available || !probe.wasi03Supported || !probe.binaryPath) {
    return blockedOutcome(
      probe.reason ??
        `Wasmtime ${MIN_WASMTIME_WASI03_MAJOR}+ (WASI 0.3) is unavailable; refusing unsandboxed WebAssembly execution.`,
      netEvents,
    );
  }

  const perms = new Set<PluginPermissionScope>(options.manifest.permissions);
  const allowReadWs = perms.has("read_workspace") || perms.has("write_workspace");
  const allowWriteWs = perms.has("write_workspace");

  const scratchDir = await mkdtemp(join(tmpdir(), "astra-wasm-sbox-"));
  const shadowCleanupTrees: Array<{
    rootDir: string;
    stagedDirs: string[];
    stagedFiles: string[];
  }> = [];

  try {
    const wasmFilePath = join(scratchDir, "plugin.wasm");
    await writeFile(wasmFilePath, options.entryBytes, { mode: 0o600 });

    const preopens: WasmPreopenMount[] = [];
    const guestMounts: Array<{ guestPath: string; readOnly: boolean; kind: string }> = [];
    let workspaceGuestPath: string | null = null;
    const priorityPaths = extractRequestedRelativePaths(options.input);

    if (allowReadWs) {
      let realWorkspace: string | null = null;
      if (options.workspaceDir && existsSync(options.workspaceDir)) {
        const checked = await validateWasmPreopenRoot(
          options.workspaceDir,
          options.policyContext,
          options.exclusionPolicy,
        );
        if (!checked.ok) {
          return blockedOutcome(checked.reason, netEvents);
        }
        realWorkspace = checked.realPath;
        workspaceGuestPath = "/workspace";
        if (allowWriteWs) {
          preopens.push({
            hostPath: realWorkspace,
            guestPath: workspaceGuestPath,
            readOnly: false,
          });
        } else {
          const shadowWs = join(scratchDir, "ro-workspace");
          const staged = await materializeReadOnlyShadow({
            realRoot: realWorkspace,
            destDir: shadowWs,
            policyContext: options.policyContext,
            exclusionPolicy: options.exclusionPolicy,
            priorityRelPaths: priorityPaths,
            platform: options.platform,
          });
          shadowCleanupTrees.push({ rootDir: shadowWs, ...staged });
          preopens.push({
            hostPath: shadowWs,
            guestPath: workspaceGuestPath,
            readOnly: true,
          });
        }
        guestMounts.push({
          guestPath: workspaceGuestPath,
          readOnly: !allowWriteWs,
          kind: "workspace",
        });
      }

      const extraSpecs: Array<{ raw: string; writable: boolean; kind: string }> = [
        ...(options.approvedTelemetryDirs ?? []).map((raw) => ({
          raw,
          writable: false,
          kind: "telemetry",
        })),
        ...(options.approvedRoots ?? []).map((raw) => ({
          raw,
          writable: false,
          kind: "vault",
        })),
        ...(options.approvedRenderRoots ?? []).map((raw) => ({
          raw,
          writable: allowWriteWs,
          kind: "render",
        })),
      ];

      const seenReal = new Set<string>(realWorkspace ? [realWorkspace] : []);
      let extraIndex = 0;
      for (const spec of extraSpecs) {
        if (!spec.raw.trim()) continue;
        const checked = await validateWasmPreopenRoot(
          spec.raw,
          options.policyContext,
          options.exclusionPolicy,
        );
        if (!checked.ok) {
          return blockedOutcome(checked.reason, netEvents);
        }
        if (seenReal.has(checked.realPath)) continue;
        if (realWorkspace && isInside(checked.realPath, realWorkspace)) continue;
        seenReal.add(checked.realPath);

        extraIndex += 1;
        const guestPath = posix.join("/roots", String(extraIndex));
        if (spec.writable) {
          preopens.push({ hostPath: checked.realPath, guestPath, readOnly: false });
        } else {
          const shadowExtra = join(scratchDir, `ro-root-${extraIndex}`);
          const staged = await materializeReadOnlyShadow({
            realRoot: checked.realPath,
            destDir: shadowExtra,
            policyContext: options.policyContext,
            exclusionPolicy: options.exclusionPolicy,
            priorityRelPaths: priorityPaths,
            platform: options.platform,
          });
          shadowCleanupTrees.push({ rootDir: shadowExtra, ...staged });
          preopens.push({ hostPath: shadowExtra, guestPath, readOnly: true });
        }
        guestMounts.push({ guestPath, readOnly: !spec.writable, kind: spec.kind });
      }
    }

    const memoryMb = Math.max(8, Math.min(MAX_WASM_MEMORY_MB, Math.trunc(options.memoryMb)));
    const fuel = Math.max(MIN_WASM_FUEL, Math.min(MAX_WASM_FUEL, Math.trunc(options.fuel)));
    const timeoutMs = Math.max(
      100,
      Math.min(MAX_WASM_TIMEOUT_MS, Math.trunc(options.timeoutMs)),
    );
    const maxStdoutBytes = options.maxStdoutBytes ?? DEFAULT_WASM_MAX_STDOUT_BYTES;
    const maxStderrBytes = options.maxStderrBytes ?? DEFAULT_WASM_MAX_STDERR_BYTES;

    const wasmtimeArgs = buildWasmtimeRunArgs({
      wasmFilePath,
      preopens,
      fuel,
      memoryBytes: memoryMb * 1024 * 1024,
      timeoutMs,
    });

    const invokePayload = {
      protocol: ASTRA_WASM_PROTOCOL_VERSION,
      kind: "invoke",
      action: options.action,
      input: options.input,
      context: {
        action: options.action,
        ...(workspaceGuestPath ? { workspaceDir: workspaceGuestPath } : {}),
        guestMounts,
        settings: { ...options.settings },
        capabilities: {
          fsRead: allowReadWs,
          fsWrite: allowWriteWs,
          network: options.declaresNetwork,
          publicWeb: options.allowPublicWeb,
          allowedDestinations: options.destinations.map((d) =>
            `${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`,
          ),
          workspaceGuestPath,
        },
      },
    };

    const httpPolicy: WasmHostHttpPolicy = {
      declaresNetwork: options.declaresNetwork,
      destinations: options.destinations,
      allowPublicWeb: options.allowPublicWeb,
      holdRemote: options.holdRemote,
      reservedLoopbackPorts: options.reservedLoopbackPorts,
      resolveHost: options.resolveHost,
      events: netEvents,
    };
    const httpState = { count: 0 };

    const wasmtimeBinaryPath = probe.binaryPath;
    const spawnOutcome = await new Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      outputExceeded: boolean;
      finalFrame: { ok?: boolean; result?: unknown; error?: string } | null;
      spawnError?: string;
    }>((resolveSpawn) => {
      const child = spawn(wasmtimeBinaryPath, wasmtimeArgs, {
        cwd: scratchDir,
        env: buildCleanWasmHostEnv(options.platform),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdoutBytes = 0;
      let stderrBytes = 0;
      let stdoutText = "";
      let stderrText = "";
      let lineBuffer = "";
      let timedOut = false;
      let outputExceeded = false;
      let finalFrame: { ok?: boolean; result?: unknown; error?: string } | null = null;
      let settled = false;
      const inFlightHostCalls = new Set<Promise<void>>();

      const finish = (
        exitCode: number | null,
        sig: NodeJS.Signals | null,
        spawnError?: string,
      ): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        options.signal?.removeEventListener("abort", onAbort);
        resolveSpawn({
          exitCode,
          signal: sig,
          stdout: stdoutText,
          stderr: stderrText,
          timedOut,
          outputExceeded,
          finalFrame,
          ...(spawnError ? { spawnError } : {}),
        });
      };

      const killChild = (): void => {
        try {
          child.kill("SIGKILL");
        } catch {
          try {
            child.kill();
          } catch {
            // already gone
          }
        }
      };

      // Host wall-clock kill timer sits slightly above Wasmtime's internal epoch timeout
      // so Wasmtime gets first chance to emit a clean timeout trap.
      const killTimer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs + 750);

      const onAbort = (): void => {
        killChild();
      };
      if (options.signal) {
        if (options.signal.aborted) {
          killChild();
        } else {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      const handleStdoutLine = (rawLine: string): void => {
        const trimmed = rawLine.trim();
        if (!trimmed.startsWith("{")) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        if (parsed["kind"] === "host_http" && typeof parsed["url"] === "string") {
          const reqFrame = parsed as unknown as HostHttpFrameRequest;
          const p = executeMediatedWasmHttp(reqFrame, httpPolicy, httpState, options.signal)
            .then((resp) => {
              if (!child.stdin.destroyed && !child.stdin.writableEnded) {
                child.stdin.write(`${JSON.stringify(resp)}\n`);
              }
            })
            .catch(() => undefined);
          inFlightHostCalls.add(p);
          void p.finally(() => inFlightHostCalls.delete(p));
          return;
        }
        if (parsed["kind"] === "result" || typeof parsed["ok"] === "boolean") {
          finalFrame = {
            ok: parsed["ok"] === true,
            ...(parsed["result"] !== undefined ? { result: parsed["result"] } : {}),
            ...(typeof parsed["error"] === "string" ? { error: parsed["error"] } : {}),
          };
          // Close stdin cleanly so guests waiting on stdin EOF exit immediately.
          if (!child.stdin.destroyed && !child.stdin.writableEnded) {
            child.stdin.end();
          }
        }
      };

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.byteLength;
        if (stdoutBytes > maxStdoutBytes) {
          outputExceeded = true;
          killChild();
          return;
        }
        const text = chunk.toString("utf8");
        stdoutText += text;
        lineBuffer += text;
        let nl = lineBuffer.indexOf("\n");
        while (nl !== -1) {
          const line = lineBuffer.slice(0, nl);
          lineBuffer = lineBuffer.slice(nl + 1);
          handleStdoutLine(line);
          nl = lineBuffer.indexOf("\n");
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        if (stderrBytes >= maxStderrBytes) return;
        const remaining = maxStderrBytes - stderrBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrBytes += slice.byteLength;
        stderrText += slice.toString("utf8");
      });

      child.stdin.on("error", () => undefined);
      child.on("error", (err) => finish(null, null, err.message));
      child.on("close", (code, sig) => {
        if (lineBuffer.trim()) {
          handleStdoutLine(lineBuffer);
          lineBuffer = "";
        }
        void Promise.allSettled([...inFlightHostCalls]).finally(() => {
          finish(code, sig);
        });
      });

      // Deliver the structured invocation payload as a single NDJSON line.
      // When the plugin has no network permission, close stdin immediately so both
      // line-based and read_to_end() WASI guests finish without waiting.
      child.stdin.write(`${JSON.stringify(invokePayload)}\n`);
      if (!options.declaresNetwork) {
        child.stdin.end();
      }
    });

    const stdout = withoutSecrets(spawnOutcome.stdout);
    const stderr = withoutSecrets(spawnOutcome.stderr);

    if (spawnOutcome.spawnError) {
      return blockedOutcome(
        `Failed to launch Wasmtime sandbox: ${spawnOutcome.spawnError}`,
        netEvents,
      );
    }

    if (options.signal?.aborted && !spawnOutcome.finalFrame) {
      const raw: unknown = options.signal.reason;
      const why = raw instanceof Error ? raw.message : typeof raw === "string" ? raw : "";
      const reason = `Stopped: ${why || "the run was aborted."}`;
      return {
        ok: false,
        blocked: false,
        timedOut: false,
        cancelled: true,
        isolated: true,
        sandboxBackend: "wasmtime",
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    if (spawnOutcome.outputExceeded) {
      const reason = `Plugin output exceeded the ${Math.round(maxStdoutBytes / (1024 * 1024))} MiB stdout limit.`;
      return {
        ok: false,
        blocked: false,
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime",
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    const trap = describeWasmLimitTrap(stderr, { fuel, memoryMb, timeoutMs });
    if (spawnOutcome.timedOut || trap?.kind === "timeout") {
      const reason = `Plugin execution timed out after ${timeoutMs}ms.`;
      return {
        ok: false,
        blocked: false,
        timedOut: true,
        isolated: true,
        sandboxBackend: "wasmtime",
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    if (trap) {
      return {
        ok: false,
        blocked: false,
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime",
        stdout,
        stderr,
        reason: trap.reason,
        error: trap.reason,
        netEvents,
      };
    }

    if (spawnOutcome.finalFrame) {
      if (spawnOutcome.finalFrame.ok) {
        const clean = scrubUnknown(spawnOutcome.finalFrame.result ?? {});
        return {
          ok: true,
          blocked: false,
          timedOut: false,
          isolated: true,
          sandboxBackend: "wasmtime",
          result: clean,
          output: clean,
          stdout,
          stderr,
          netEvents,
        };
      }
      const errMsg = withoutSecrets(
        spawnOutcome.finalFrame.error ||
          stderr ||
          `WebAssembly plugin exited with status ${String(spawnOutcome.exitCode)}.`,
      );
      return {
        ok: false,
        blocked: /denied|permission|capability|not capable|not permitted|read-only|no such file|enoent|eacces/i.test(
          errMsg,
        ),
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime",
        stdout,
        stderr,
        reason: errMsg,
        error: errMsg,
        netEvents,
      };
    }

    const fallbackErr = withoutSecrets(
      stderr.trim() ||
        `WebAssembly plugin exited with status ${String(spawnOutcome.exitCode)} without returning a valid result frame.`,
    );
    return {
      ok: false,
      blocked: /denied|permission|capability|not capable|not permitted/i.test(fallbackErr),
      timedOut: false,
      isolated: true,
      sandboxBackend: "wasmtime",
      stdout,
      stderr,
      reason: fallbackErr,
      error: fallbackErr,
      netEvents,
    };
  } finally {
    for (const tree of shadowCleanupTrees) {
      await removeHardenedTree(tree.rootDir, tree.stagedDirs, tree.stagedFiles);
    }
    await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

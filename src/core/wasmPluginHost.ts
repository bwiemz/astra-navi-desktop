import { execFile, spawn, type ExecException } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { existsSync, statSync } from "node:fs";
import {
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest, type ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, parse, posix, resolve, win32 } from "node:path";
import type { Embedder } from "./embedder.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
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
import {
  getPluginWasiTarget,
  type PluginManifest,
  type PluginPermissionScope,
} from "./pluginSdk.ts";
import type { ResourceGovernor } from "./resourceGovernor.ts";
import { isInside, isPrivatePath, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  WasmPluginKvStore,
  type HostKvFrameRequest,
} from "./wasmPluginKv.ts";
import {
  WasmPluginVfs,
  type HostVfsFrameRequest,
  type WasmVfsMount,
} from "./wasmPluginVfs.ts";
import {
  WasmPluginWsManager,
  type HostWsFrameRequest,
  type WasmHostWsPolicy,
} from "./wasmPluginWs.ts";
import type { WasmPluginTrustTier } from "../shared/wasmCommunityIpc.ts";
import {
  ASTRA_WASM_PROTOCOL_VERSION,
  createUnavailableWasmtimeProbeStatus,
  DEFAULT_WASM_WASI_TARGET,
  MIN_WASMTIME_WASI02_MAJOR,
  MIN_WASMTIME_WASI03_MAJOR,
  type WasmtimeProbeStatus,
  type WasmWasiTarget,
} from "../shared/wasmPluginSandbox.ts";

/**
 * Cross-platform WebAssembly plugin host powered by Wasmtime 46+ (dual WASI 0.2 + WASI 0.3 /
 * Component Model).
 *
 * Security invariants (CLM-82 fail-closed, zero ambient authority):
 * 1. Binary discovery: uses `execFile` / `spawn` (never shell interpolation) against a checked
 *    absolute local path (`ASTRA_NAVI_WASMTIME_BIN`, user-local `~/.wasmtime/bin`, or checked
 *    local `PATH` entries), rejecting relative/UNC paths and refusing Wasmtime < 46.
 * 2. Capability mirroring:
 *    - Zero permissions => zero `--dir` preopens, `-S inherit-env=n`, `-S inherit-network=n`,
 *      `-S allow-ip-name-lookup=n`, `-S tcp=n`, `-S udp=n`, `-S http=n`, `-S tls=n`,
 *      `-S nn=n`, `-S config=n`, `-S keyvalue=n`.
 *    - `read_workspace` (without `write_workspace`) => zero-copy host-mediated read-only VFS
 *      (`host_vfs_read`, `host_vfs_list`, `host_vfs_stat`) with ZERO WASI `--dir` preopens
 *      (eliminates 32 MiB shadow copies and Windows NTFS `chmod` gaps; read-only by
 *      construction with per-component `lstat`/`openNoFollow`, `.git`, `.env`, `ExclusionPolicy`).
 *    - `write_workspace` => canonicalized, `ExclusionPolicy`- and `privateDirs`-checked preopen
 *      mounted at `/workspace` (never filesystem roots, `$HOME`, `dataDir`, or sensitive paths).
 *    - `embed` => local-only `LocalEmbedder` hostcall (`host_embed`), never triggering model
 *      downloads, with strict batch and text-length caps.
 *    - `kv` => sealed per-plugin KV store (`host_kv_get|set|delete|list`) persisted strictly
 *      through `EncryptedStore` (`SealedDocument`) with zero plaintext on disk.
 *    - `connect_mcp` / `read_web` => raw WASI sockets and WASI HTTP remain strictly disabled;
 *      approved HTTP (`host_http`) and bounded WebSocket (`host_ws_*`) calls are mediated over
 *      NDJSON stdio through Astra's host broker enforcing `judgeResolvedPluginDestination`.
 * 3. Resource & output caps (`R-2` governor integration): deterministic Wasmtime fuel
 *    (`-W fuel=N`), governor-clamped linear memory (`-W max-memory-size=min(manifest, governor)`
 *    with tracked slot acquisition/release + `-W trap-on-grow-failure=y`), stack/table/instance
 *    caps, Wasmtime epoch timeout (`-W timeout=Nms`) + host wall-clock kill timer, and strict
 *    stdout/stderr byte caps.
 */

export const MAX_WASM_PLUGIN_BYTES = 8 * 1024 * 1024;
export const DEFAULT_WASM_FUEL = 500_000_000;
export const MIN_WASM_FUEL = 10_000;
export const MAX_WASM_FUEL = 5_000_000_000;
export const MIN_WASM_MEMORY_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WASM_MEMORY_MB = 64;
export const MAX_WASM_MEMORY_MB = 512;
export const DEFAULT_WASM_TIMEOUT_MS = 5_000;
export const MAX_WASM_TIMEOUT_MS = 30_000;
export const DEFAULT_WASM_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WASM_MAX_STDERR_BYTES = 512 * 1024;
const WASMTIME_PROBE_TIMEOUT_MS = 5_000;

/** Host-mediated HTTP caps per plugin invocation. */
const DEFAULT_HOST_HTTP_MAX_REQUESTS = 16;
const DEFAULT_HOST_HTTP_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_HOST_HTTP_MAX_REQUEST_BODY_BYTES = 1 * 1024 * 1024;
const DEFAULT_HOST_HTTP_TIMEOUT_MS = 8_000;
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const HTTP_HEADER_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// eslint-disable-next-line no-control-regex
const HTTP_HEADER_VALUE_FORBIDDEN_RE = /[\x00-\x08\x0a-\x1f\x7f\r\n]/;

/** Host-mediated local embedder caps per plugin invocation. */
export const WASM_EMBED_MAX_CALLS_PER_RUN = 16;
export const WASM_EMBED_MAX_BATCH = 16;
export const WASM_EMBED_MAX_TEXT_CHARS = 1_200;
export const WASM_EMBED_MAX_DIMENSIONS = 4_096;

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

  const wasi02Supported = parsed.major >= MIN_WASMTIME_WASI02_MAJOR;
  const wasi03Supported = parsed.major >= MIN_WASMTIME_WASI03_MAJOR;
  const status: WasmtimeProbeStatus = {
    available: wasi03Supported,
    binaryPath: resolved.binaryPath,
    version: parsed.version,
    majorVersion: parsed.major,
    wasi02Supported,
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
  /** WASI execution target (`"wasi-0.2"` => `-S p3=n`; `"wasi-0.3"` => `-S p3=y -W component-model-async=y`). */
  wasiTarget?: WasmWasiTarget;
  maxWasmStackBytes?: number;
  maxResources?: number;
  maxIoSizeBytes?: number;
  maxComponentHandles?: number;
}

/**
 * Builds deterministic, fail-closed `wasmtime run` CLI arguments for Wasmtime 46+ supporting
 * BOTH stable WASI 0.2 (`"wasi-0.2"`) and WASI 0.3 (`"wasi-0.3"`).
 *
 * Preserves 100% of CLM-82 zero ambient authority: raw WASI networking (`inherit-network`,
 * `allow-ip-name-lookup`, `tcp`, `udp`, `http`, `tls`), host environment inheritance
 * (`inherit-env`), and WASI `nn`/`config`/`keyvalue` are ALWAYS disabled.
 */
export function buildWasmtimeRunArgs(options: BuildWasmtimeRunArgsOptions): string[] {
  const wasiTarget: WasmWasiTarget = options.wasiTarget ?? DEFAULT_WASM_WASI_TARGET;
  const enableP3 = wasiTarget === "wasi-0.3";
  const fuel = Math.max(MIN_WASM_FUEL, Math.min(MAX_WASM_FUEL, Math.trunc(options.fuel)));
  const memoryBytes = Math.max(
    MIN_WASM_MEMORY_BYTES,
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
    // Disable host-global ~/.cache/wasmtime writes (works in unshare/read-only HOME and avoids cross-plugin cache leaks).
    "-C",
    "cache=n",
    // WASI 0.2 / 0.3 CLI stdio only; zero ambient authority (CLM-82).
    "-S",
    "cli=y",
    "-S",
    enableP3 ? "p3=y" : "p3=n",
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
    // Component Model (sync for WASI 0.2, async enabled for WASI 0.3) + deterministic resource bounds.
    "-W",
    "component-model=y",
    "-W",
    enableP3 ? "component-model-async=y" : "component-model-async=n",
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

export interface HostEmbedFrameRequest {
  protocol?: string;
  kind: "host_embed";
  id: string;
  texts: unknown;
  embedKind?: "query" | "passage";
}

export interface HostEmbedFrameResponse {
  protocol: typeof ASTRA_WASM_PROTOCOL_VERSION;
  kind: "host_embed_result";
  id: string;
  ok: boolean;
  blocked?: boolean;
  dimensions?: number;
  vectors?: number[][];
  error?: string;
}

export interface WasmHostEmbedder extends Embedder {
  isLoaded?(): boolean;
  isOnDisk?(): boolean;
}

export interface WasmHostEmbedPolicy {
  allowEmbed: boolean;
  embedder?: WasmHostEmbedder | null;
  maxCalls?: number;
  maxBatch?: number;
  maxTextChars?: number;
}

/**
 * Evaluates and executes one host-mediated local embedding request for a WASM plugin.
 * Strictly manifest-gated (`"embed"`), strictly local-only (never triggers Hugging Face
 * model downloads), caps batch size and per-text length, and validates finite float outputs.
 */
export async function executeMediatedWasmEmbed(
  req: HostEmbedFrameRequest,
  policy: WasmHostEmbedPolicy,
  state: { count: number },
): Promise<HostEmbedFrameResponse> {
  const id = typeof req.id === "string" && req.id.length <= 64 ? req.id : "embed";
  const fail = (error: string, blocked = false): HostEmbedFrameResponse => ({
    protocol: ASTRA_WASM_PROTOCOL_VERSION,
    kind: "host_embed_result",
    id,
    ok: false,
    ...(blocked ? { blocked: true } : {}),
    error: withoutSecrets(error),
  });

  if (!policy.allowEmbed) {
    return fail(
      'Plugin embed access denied: this plugin did not declare the "embed" permission.',
      true,
    );
  }

  const maxCalls = policy.maxCalls ?? WASM_EMBED_MAX_CALLS_PER_RUN;
  if (state.count >= maxCalls) {
    return fail(`Plugin embed call limit reached (${maxCalls} calls per run).`, true);
  }
  state.count += 1;

  const embedder = policy.embedder ?? null;
  if (!embedder) {
    return fail("Local embedder is unavailable on this host.", false);
  }

  // Strictly local-only: never trigger a network model download from a WASM plugin call.
  const status = typeof embedder.status === "function" ? embedder.status() : undefined;
  if (status === "not-downloaded" || status === "downloading") {
    return fail(
      "Local embedder model is not downloaded on disk; WASM plugins cannot trigger model downloads.",
      true,
    );
  }
  const embedderLoaded = typeof embedder.isLoaded === "function" ? embedder.isLoaded() : false;
  if (typeof embedder.isOnDisk === "function" && !embedderLoaded && !embedder.isOnDisk()) {
    return fail(
      "Local embedder model is not downloaded on disk; WASM plugins cannot trigger model downloads.",
      true,
    );
  }

  if (!Array.isArray(req.texts) || req.texts.length === 0) {
    return fail("Plugin embed request requires a non-empty `texts` array.", true);
  }
  const maxBatch = policy.maxBatch ?? WASM_EMBED_MAX_BATCH;
  if (req.texts.length > maxBatch) {
    return fail(
      `Plugin embed batch size (${req.texts.length}) exceeds maximum (${maxBatch}).`,
      true,
    );
  }

  const maxChars = policy.maxTextChars ?? WASM_EMBED_MAX_TEXT_CHARS;
  const cleanTexts: string[] = [];
  for (let i = 0; i < req.texts.length; i += 1) {
    const item = req.texts[i];
    if (typeof item !== "string") {
      return fail(`Plugin embed input at index ${i} must be a string.`, true);
    }
    if (item.trim().length === 0) {
      return fail(`Plugin embed input at index ${i} cannot be empty.`, true);
    }
    if (item.length > maxChars) {
      return fail(
        `Plugin embed input at index ${i} exceeds maximum length (${maxChars} characters).`,
        true,
      );
    }
    cleanTexts.push(item);
  }

  const embedKind = req.embedKind ?? "passage";
  if (embedKind !== "query" && embedKind !== "passage") {
    return fail(`Invalid embed kind "${String(embedKind)}" (expected "query" or "passage").`, true);
  }

  let rawVecs: Float32Array[];
  try {
    rawVecs = await embedder.embed(cleanTexts, embedKind);
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err), false);
  }

  if (!Array.isArray(rawVecs) || rawVecs.length !== cleanTexts.length) {
    return fail("Local embedder returned an unexpected number of vectors.", false);
  }

  const vectors: number[][] = [];
  let expectedDim: number | null = null;
  for (const vec of rawVecs) {
    if (!vec || typeof vec.length !== "number" || vec.length === 0) {
      return fail("Local embedder returned an empty vector.", false);
    }
    if (vec.length > WASM_EMBED_MAX_DIMENSIONS) {
      return fail(
        `Local embedder vector dimension (${vec.length}) exceeds host limit (${WASM_EMBED_MAX_DIMENSIONS}).`,
        false,
      );
    }
    if (expectedDim === null) expectedDim = vec.length;
    else if (vec.length !== expectedDim) {
      return fail("Local embedder returned inconsistent vector dimensions.", false);
    }
    const nums = new Array<number>(vec.length);
    for (let j = 0; j < vec.length; j += 1) {
      const v = vec[j];
      if (typeof v !== "number" || !Number.isFinite(v)) {
        return fail("Local embedder produced a non-finite float value.", false);
      }
      nums[j] = v;
    }
    vectors.push(nums);
  }

  return {
    protocol: ASTRA_WASM_PROTOCOL_VERSION,
    kind: "host_embed_result",
    id,
    ok: true,
    dimensions: expectedDim ?? 0,
    vectors,
  };
}

/**
 * Computes the R-2 clamped WebAssembly linear memory ceiling in bytes:
 * `min(manifestCap, governorBudget)`, where `manifestCap = min(requestedMemoryMb, manifest.wasmMaxMemoryMb)`.
 */
export function computeClampedWasmMemoryBytes(options: {
  requestedMemoryMb: number;
  manifestMaxMemoryMb?: number;
  explicitMaxMemoryBytes?: number;
  resourceGovernor?: ResourceGovernor | null;
}): { ok: true; memoryBytes: number; manifestCapBytes: number; governorBudgetBytes: number | null } | { ok: false; reason: string } {
  const effectiveReqMb =
    options.manifestMaxMemoryMb !== undefined
      ? Math.min(options.requestedMemoryMb, options.manifestMaxMemoryMb)
      : options.requestedMemoryMb;
  const manifestCapBytes = Math.max(
    MIN_WASM_MEMORY_BYTES,
    Math.min(MAX_WASM_MEMORY_MB * 1024 * 1024, Math.trunc(effectiveReqMb) * 1024 * 1024),
  );

  let governorBudgetBytes: number | null = null;
  if (
    options.explicitMaxMemoryBytes !== undefined &&
    Number.isFinite(options.explicitMaxMemoryBytes)
  ) {
    governorBudgetBytes = Math.max(0, Math.trunc(options.explicitMaxMemoryBytes));
  }
  if (options.resourceGovernor) {
    const govBudget = options.resourceGovernor.getWasmMemoryBudgetBytes();
    governorBudgetBytes =
      governorBudgetBytes === null ? govBudget : Math.min(governorBudgetBytes, govBudget);
  }

  const effectiveBytes =
    governorBudgetBytes === null
      ? manifestCapBytes
      : Math.min(manifestCapBytes, governorBudgetBytes);

  if (effectiveBytes < MIN_WASM_MEMORY_BYTES) {
    return {
      ok: false,
      reason: `WebAssembly RAM budget exhausted by ResourceGovernor (R-2 RAM cap: ${effectiveBytes} bytes < minimum ${MIN_WASM_MEMORY_BYTES} bytes).`,
    };
  }
  return {
    ok: true,
    memoryBytes: effectiveBytes,
    manifestCapBytes,
    governorBudgetBytes,
  };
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

  if (typeof req.url !== "string" || /[\r\n\0]/.test(req.url)) {
    return fail("HTTP URL contains illegal CR/LF/NUL control characters.", true);
  }

  let url: URL;
  try {
    url = new URL(req.url);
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
      if (typeof v !== "string") {
        return fail(`Invalid HTTP header value for "${withoutSecrets(k.slice(0, 64))}".`, true);
      }
      if (!HTTP_HEADER_TOKEN_RE.test(k) || HTTP_HEADER_VALUE_FORBIDDEN_RE.test(v)) {
        return fail("Refused unsafe HTTP header name or CRLF/control characters in header.", true);
      }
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

    let clientReq: ClientRequest;
    try {
      clientReq = reqFn(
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
              if (typeof v === "string") respHeaders[k] = withoutSecrets(v);
              else if (Array.isArray(v)) respHeaders[k] = withoutSecrets(v.join(", "));
            }
            done({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: "host_http_result",
              id,
              ok: true,
              status: res.statusCode ?? 0,
              headers: respHeaders,
              body: withoutSecrets(Buffer.concat(chunks).toString("utf8")),
            });
          });
          res.on("error", (err) => done(fail(err.message)));
        },
      );
    } catch (err) {
      done(fail(err instanceof Error ? err.message : String(err), true));
      return;
    }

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
  /** Optional explicit WASI target override (`"wasi-0.2"` or `"wasi-0.3"`). Defaults to `manifest.wasiTarget ?? "wasi-0.3"`. */
  wasiTarget?: WasmWasiTarget;
  /** Optional R-2 hard RAM ceiling in bytes (clamped via `min(manifestCap, governorBudget)`). */
  wasmMaxMemoryBytes?: number;
  /** Optional `ResourceGovernor` for R-2 RAM cap clamping and tracked WASM RAM slot accounting. */
  resourceGovernor?: ResourceGovernor | null;
  /** Optional local embedder for manifest-gated `host_embed` calls (strictly local-only). */
  embedder?: WasmHostEmbedder | null;
  /** Host override that can disable `host_embed` even when manifest declares `"embed"` (default true when declared). */
  allowLocalEmbed?: boolean;
  /** Optional `EncryptedStore` backing manifest-gated sealed per-plugin KV (`host_kv_*`). */
  encryptedStore?: EncryptedStore | null;
  /** Optional trust tier verified by `PluginSandbox` / `CommunityPublisherKeyring`. */
  trustTier?: WasmPluginTrustTier;
  /** Optional host override that can disable `host_kv_*` even when manifest declares `"kv"` (default true when declared). */
  allowKv?: boolean;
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
  trustTier?: WasmPluginTrustTier;
  wasiTarget?: WasmWasiTarget;
  effectiveMemoryBytes?: number;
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
 * Executes a verified, Ed25519-signed WebAssembly plugin inside Wasmtime 46+ (WASI 0.2 or 0.3).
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

  const wasiTarget: WasmWasiTarget = options.wasiTarget ?? getPluginWasiTarget(options.manifest);

  const probe = options.probeWasmtime
    ? await options.probeWasmtime()
    : await probeWasmtime({
        platform: options.platform,
        ...(options.wasmtimeBin ? { explicitBinaryPath: options.wasmtimeBin } : {}),
      });
  const targetReady =
    wasiTarget === "wasi-0.3"
      ? probe.available && probe.wasi03Supported
      : probe.available && (probe.wasi02Supported ?? probe.wasi03Supported);
  if (!targetReady || !probe.binaryPath) {
    return blockedOutcome(
      probe.reason ??
        `Wasmtime ${MIN_WASMTIME_WASI03_MAJOR}+ (${wasiTarget}) is unavailable; refusing unsandboxed WebAssembly execution.`,
      netEvents,
    );
  }

  const trustTier: WasmPluginTrustTier = options.trustTier ?? "first-party";
  const isDevUnsigned = trustTier === "dev-unsigned";
  // Defense-in-depth runtime hard-lock for unsigned local dev `.wasm` quarantine:
  // unconditionally disable host_http, host_ws, network, allowed destinations, and secrets/settings.
  const effectiveDeclaresNetwork = isDevUnsigned ? false : options.declaresNetwork;
  const effectiveAllowPublicWeb = isDevUnsigned ? false : options.allowPublicWeb;
  const effectiveDestinations: readonly PluginNetDestination[] = isDevUnsigned
    ? []
    : options.destinations;
  const effectiveHoldRemote = isDevUnsigned ? null : options.holdRemote;
  const effectiveSettings: Readonly<Record<string, unknown>> = isDevUnsigned
    ? {}
    : { ...options.settings };

  const perms = new Set<PluginPermissionScope>(options.manifest.permissions);
  const allowReadWs = perms.has("read_workspace") || perms.has("write_workspace");
  const allowWriteWs = perms.has("write_workspace");
  const allowEmbed = perms.has("embed") && options.allowLocalEmbed !== false;
  const allowKv = perms.has("kv") && options.allowKv !== false;

  // R-2 WASM RAM Cap: strictly clamp to min(manifestCap, governorBudget) and track slot cleanly.
  const ramClamp = computeClampedWasmMemoryBytes({
    requestedMemoryMb: options.memoryMb,
    manifestMaxMemoryMb: options.manifest.wasmMaxMemoryMb,
    explicitMaxMemoryBytes: options.wasmMaxMemoryBytes,
    resourceGovernor: options.resourceGovernor,
  });
  if (!ramClamp.ok) {
    return blockedOutcome(ramClamp.reason, netEvents);
  }
  let effectiveMemoryBytes = ramClamp.memoryBytes;
  let acquiredGovernorSlotId: string | null = null;

  const governor = options.resourceGovernor ?? null;
  if (governor) {
    const slotId = `wasm:${options.manifest.id}:${randomBytes(6).toString("hex")}`;
    let alloc = await governor.requestAllocation({
      id: slotId,
      kind: "wasm",
      label: `WASM Plugin (${options.manifest.id})`,
      vramBytes: 0,
      ramBytes: effectiveMemoryBytes,
      priority: 30,
      evictable: false,
    });
    if (!alloc.granted) {
      const remainingHeadroom = Math.max(
        0,
        alloc.cpuRamCapBytes - Math.max(0, alloc.projectedRamBytes - effectiveMemoryBytes),
      );
      if (remainingHeadroom >= MIN_WASM_MEMORY_BYTES && remainingHeadroom < effectiveMemoryBytes) {
        effectiveMemoryBytes = remainingHeadroom;
        alloc = await governor.requestAllocation({
          id: slotId,
          kind: "wasm",
          label: `WASM Plugin (${options.manifest.id})`,
          vramBytes: 0,
          ramBytes: effectiveMemoryBytes,
          priority: 30,
          evictable: false,
        });
      }
      if (!alloc.granted) {
        return blockedOutcome(alloc.reason, netEvents);
      }
    }
    acquiredGovernorSlotId = slotId;
  }

  let scratchDir: string | null = null;
  const wsPolicy: WasmHostWsPolicy = {
    declaresNetwork: effectiveDeclaresNetwork,
    destinations: effectiveDestinations,
    allowPublicWeb: effectiveAllowPublicWeb,
    holdRemote: effectiveHoldRemote,
    reservedLoopbackPorts: options.reservedLoopbackPorts,
    resolveHost: options.resolveHost,
    events: netEvents,
  };
  const wsManager = new WasmPluginWsManager(wsPolicy, options.signal);

  try {
    scratchDir = await mkdtemp(join(tmpdir(), "astra-wasm-sbox-"));
    const wasmFilePath = join(scratchDir, "plugin.wasm");
    await writeFile(wasmFilePath, options.entryBytes, { mode: 0o600 });

    const preopens: WasmPreopenMount[] = [];
    const vfsMounts: WasmVfsMount[] = [];
    const guestMounts: Array<{ guestPath: string; readOnly: boolean; kind: string; transport: "vfs" | "preopen" }> = [];
    let workspaceGuestPath: string | null = null;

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
        vfsMounts.push({
          guestPath: workspaceGuestPath,
          realPath: realWorkspace,
          kind: "workspace",
        });
        // Zero WASI `--dir` preopens for read_workspace-only plugins!
        // Only write_workspace receives a preopened directory descriptor.
        if (allowWriteWs) {
          preopens.push({
            hostPath: realWorkspace,
            guestPath: workspaceGuestPath,
            readOnly: false,
          });
        }
        guestMounts.push({
          guestPath: workspaceGuestPath,
          readOnly: !allowWriteWs,
          kind: "workspace",
          transport: allowWriteWs ? "preopen" : "vfs",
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
        vfsMounts.push({
          guestPath,
          realPath: checked.realPath,
          kind: spec.kind,
        });
        if (spec.writable) {
          preopens.push({ hostPath: checked.realPath, guestPath, readOnly: false });
        }
        guestMounts.push({
          guestPath,
          readOnly: !spec.writable,
          kind: spec.kind,
          transport: spec.writable ? "preopen" : "vfs",
        });
      }
    }

    const vfs = new WasmPluginVfs({
      enabled: allowReadWs,
      mounts: vfsMounts,
      policyContext: options.policyContext,
      exclusionPolicy: options.exclusionPolicy,
      platform: options.platform,
    });
    const kvStore = new WasmPluginKvStore({
      pluginId: options.manifest.id,
      enabled: allowKv,
      encryptedStore: options.encryptedStore ?? null,
    });
    const embedPolicy: WasmHostEmbedPolicy = {
      allowEmbed,
      embedder: options.embedder ?? null,
    };
    const embedState = { count: 0 };

    const effectiveMemoryMb = Math.max(1, Math.round(effectiveMemoryBytes / (1024 * 1024)));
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
      memoryBytes: effectiveMemoryBytes,
      timeoutMs,
      wasiTarget,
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
        settings: effectiveSettings,
        capabilities: {
          fsRead: allowReadWs,
          fsWrite: allowWriteWs,
          vfsRead: allowReadWs,
          network: effectiveDeclaresNetwork,
          publicWeb: effectiveAllowPublicWeb,
          ws: effectiveDeclaresNetwork,
          embed: allowEmbed,
          kv: allowKv,
          trustTier,
          wasiTarget,
          memoryCapBytes: effectiveMemoryBytes,
          allowedDestinations: effectiveDestinations.map((d) =>
            `${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`,
          ),
          workspaceGuestPath,
        },
      },
    };

    const httpPolicy: WasmHostHttpPolicy = {
      declaresNetwork: effectiveDeclaresNetwork,
      destinations: effectiveDestinations,
      allowPublicWeb: effectiveAllowPublicWeb,
      holdRemote: effectiveHoldRemote,
      reservedLoopbackPorts: options.reservedLoopbackPorts,
      resolveHost: options.resolveHost,
      events: netEvents,
    };
    const httpState = { count: 0 };

    const wasmtimeBinaryPath = probe.binaryPath;
    const activeScratchDir = scratchDir;
    const spawnOutcome = await new Promise<{
      exitCode: number | null;
      signal: NodeJS.Signals | null;
      stdout: string;
      stderr: string;
      timedOut: boolean;
      outputExceeded: boolean;
      hostCallBlocked: boolean;
      finalFrame: { ok?: boolean; result?: unknown; error?: string } | null;
      spawnError?: string;
    }>((resolveSpawn) => {
      const child = spawn(wasmtimeBinaryPath, wasmtimeArgs, {
        cwd: activeScratchDir,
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
      let hostCallBlocked = false;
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
        wsManager.closeAll();
        resolveSpawn({
          exitCode,
          signal: sig,
          stdout: stdoutText,
          stderr: stderrText,
          timedOut,
          outputExceeded,
          hostCallBlocked,
          finalFrame,
          ...(spawnError ? { spawnError } : {}),
        });
      };

      const killChild = (): void => {
        wsManager.closeAll();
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

      const dispatchHostCall = (work: Promise<unknown>): void => {
        const p = work
          .then((resp) => {
            if (
              resp &&
              typeof resp === "object" &&
              (resp as { blocked?: unknown }).blocked === true
            ) {
              hostCallBlocked = true;
            }
            if (!child.stdin.destroyed && !child.stdin.writableEnded) {
              child.stdin.write(`${JSON.stringify(resp)}\n`);
            }
          })
          .catch(() => undefined);
        inFlightHostCalls.add(p);
        void p.finally(() => inFlightHostCalls.delete(p));
      };

      const handleStdoutLine = (rawLine: string): void => {
        const trimmed = rawLine.trim();
        if (!trimmed.startsWith("{")) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(trimmed) as Record<string, unknown>;
        } catch {
          return;
        }
        const kind = parsed["kind"];
        if (kind === "host_http") {
          const reqFrame = parsed as unknown as HostHttpFrameRequest;
          if (isDevUnsigned) {
            const id =
              typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "req";
            netEvents.push({
              host: "denied",
              port: 0,
              allowed: false,
              reason: "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
            });
            dispatchHostCall(
              Promise.resolve({
                protocol: ASTRA_WASM_PROTOCOL_VERSION,
                kind: "host_http_result",
                id,
                ok: false,
                blocked: true,
                error:
                  "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
              }),
            );
            return;
          }
          dispatchHostCall(executeMediatedWasmHttp(reqFrame, httpPolicy, httpState, options.signal));
          return;
        }
        if (kind === "host_vfs_read" || kind === "host_vfs_list" || kind === "host_vfs_stat") {
          const reqFrame = parsed as unknown as HostVfsFrameRequest;
          dispatchHostCall(vfs.dispatch(reqFrame));
          return;
        }
        if (kind === "host_embed") {
          const reqFrame = parsed as unknown as HostEmbedFrameRequest;
          dispatchHostCall(executeMediatedWasmEmbed(reqFrame, embedPolicy, embedState));
          return;
        }
        if (
          kind === "host_kv_get" ||
          kind === "host_kv_set" ||
          kind === "host_kv_delete" ||
          kind === "host_kv_list"
        ) {
          const reqFrame = parsed as unknown as HostKvFrameRequest;
          dispatchHostCall(kvStore.dispatch(reqFrame));
          return;
        }
        if (
          kind === "host_ws_open" ||
          kind === "host_ws_send" ||
          kind === "host_ws_recv" ||
          kind === "host_ws_close" ||
          kind === "host_ws_exchange"
        ) {
          const reqFrame = parsed as unknown as HostWsFrameRequest;
          if (isDevUnsigned) {
            const id =
              typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "ws";
            netEvents.push({
              host: "denied",
              port: 0,
              allowed: false,
              reason: "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
            });
            dispatchHostCall(
              Promise.resolve({
                protocol: ASTRA_WASM_PROTOCOL_VERSION,
                kind: "host_ws_result",
                id,
                ok: false,
                blocked: true,
                error:
                  "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
              }),
            );
            return;
          }
          dispatchHostCall(wsManager.dispatch(reqFrame));
          return;
        }
        if (kind === "result" || typeof parsed["ok"] === "boolean") {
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
      // Keep stdin open for bidirectional NDJSON hostcalls (VFS, KV, embed, HTTP, WS);
      // stdin closes automatically when the guest emits its `result` frame.
      child.stdin.write(`${JSON.stringify(invokePayload)}\n`);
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
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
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
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    const trap = describeWasmLimitTrap(stderr, { fuel, memoryMb: effectiveMemoryMb, timeoutMs });
    if (spawnOutcome.timedOut || trap?.kind === "timeout") {
      const reason = `Plugin execution timed out after ${timeoutMs}ms.`;
      return {
        ok: false,
        blocked: false,
        timedOut: true,
        isolated: true,
        sandboxBackend: "wasmtime",
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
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
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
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
          trustTier,
          wasiTarget,
          effectiveMemoryBytes,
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
        blocked:
          spawnOutcome.hostCallBlocked ||
          /denied|permission|capability|not capable|not permitted|read-only|no such file|enoent|eacces|blocked|forbidden|quota|limit|cap|exhausted|symlink|reparse|traversal|git control|excluded|not downloaded|outside approved|unsafe|unsupported|quarantine|hard-locks/i.test(
            errMsg,
          ),
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime",
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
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
      trustTier,
      wasiTarget,
      effectiveMemoryBytes,
      stdout,
      stderr,
      reason: fallbackErr,
      error: fallbackErr,
      netEvents,
    };
  } finally {
    wsManager.closeAll();
    if (governor && acquiredGovernorSlotId) {
      await governor.releaseSlot(acquiredGovernorSlotId).catch(() => undefined);
    }
    if (scratchDir) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export interface WasmPluginHostOptions {
  wasmtimeBin?: string;
  probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  resourceGovernor?: ResourceGovernor | null | (() => ResourceGovernor | null | undefined);
  wasmMaxMemoryBytes?: number | (() => number | undefined);
  embedder?: WasmHostEmbedder | null | (() => WasmHostEmbedder | null | undefined);
  encryptedStore?: EncryptedStore | null | (() => EncryptedStore | null | undefined);
}

/**
 * Stateful WebAssembly plugin host wrapper binding host services (`ResourceGovernor`,
 * `LocalEmbedder`, `EncryptedStore`, `wasmtimeBin`) to `executeWasmPlugin()`.
 */
export class WasmPluginHost {
  private readonly options: WasmPluginHostOptions;

  constructor(options: WasmPluginHostOptions = {}) {
    this.options = options;
  }

  private resolveGovernor(): ResourceGovernor | null {
    const src = this.options.resourceGovernor;
    return (typeof src === "function" ? src() : src) ?? null;
  }

  private resolveMaxMemoryBytes(): number | undefined {
    const src = this.options.wasmMaxMemoryBytes;
    return typeof src === "function" ? src() : src;
  }

  private resolveEmbedder(): WasmHostEmbedder | null {
    const src = this.options.embedder;
    return (typeof src === "function" ? src() : src) ?? null;
  }

  private resolveEncryptedStore(): EncryptedStore | null {
    const src = this.options.encryptedStore;
    return (typeof src === "function" ? src() : src) ?? null;
  }

  async execute(options: WasmPluginExecuteOptions): Promise<WasmPluginExecutionOutcome> {
    const maxBytes = options.wasmMaxMemoryBytes ?? this.resolveMaxMemoryBytes();
    const governor = options.resourceGovernor ?? this.resolveGovernor();
    const embedder = options.embedder ?? this.resolveEmbedder();
    const encryptedStore = options.encryptedStore ?? this.resolveEncryptedStore();
    return executeWasmPlugin({
      ...options,
      ...(this.options.wasmtimeBin && !options.wasmtimeBin
        ? { wasmtimeBin: this.options.wasmtimeBin }
        : {}),
      ...(this.options.probeWasmtime && !options.probeWasmtime
        ? { probeWasmtime: this.options.probeWasmtime }
        : {}),
      ...(maxBytes !== undefined ? { wasmMaxMemoryBytes: maxBytes } : {}),
      ...(governor ? { resourceGovernor: governor } : {}),
      ...(embedder ? { embedder } : {}),
      ...(encryptedStore ? { encryptedStore } : {}),
    });
  }
}

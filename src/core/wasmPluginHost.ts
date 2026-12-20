import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { constants as fsConstants, existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { request as httpRequest, type ClientRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { basename, dirname, isAbsolute, join, parse, posix, resolve } from "node:path";
import type { Writable } from "node:stream";
import type { Embedder } from "./embedder.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import type { ExclusionPolicy } from "./exclusionPolicy.ts";
import { openNoFollow } from "./noFollowOpen.ts";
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
import type {
  PluginManifest,
  PluginPermissionScope,
} from "./pluginSdk.ts";
import {
  getPluginWasiTarget,
  inspectWasmBinary as inspectWasmBinaryImpl,
  MAX_WASM_PLUGIN_BYTES as MAX_WASM_PLUGIN_BYTES_META,
  type WasmBinaryFormat,
  type WasmBinaryInspection,
  type WasmBinaryInspectionFailure,
} from "./pluginWasmMeta.ts";
import {
  PROOF_CARRYING_WASI_TRUST_TIER,
  verifyProofCarryingWasiPlugin,
  type ProofCarryingWasiBundle,
} from "./proofCarryingWasi.ts";
import {
  ensurePrivateRuntimeDir,
  privateRuntimeDirSync,
  tidyPrivateRuntimeDir,
  type PrivateRuntimeDir,
} from "./ramDir.ts";
import type { ResourceGovernor } from "./resourceGovernor.ts";
import { isInside, isPrivatePath, isSensitivePath } from "./riskRules.ts";
import { withoutSecrets } from "./secrets.ts";
import { isInsideDataDir, type TransientDirs } from "./transientDirs.ts";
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
import {
  buildScrubbedProbeEnv,
  getRecordedAstraWasmHostBinaryDigest,
  getRecordedWasmtimeBinaryDigest,
  locateAstraWasmHost,
  locateWasmtime,
  parseWasmtimeVersionOutput,
  recordWasmtimeBinaryDigest,
  resetWasmtimePreSpawnCacheForTest,
  resolveWasmtimeCandidate,
  verifyAstraWasmHostBinaryPreSpawn,
  verifyWasmtimeBinaryPreSpawn,
  type AstraWasmHostLocatorResult,
  type WasmtimeExecFileFn,
} from "./wasmtimeLocator.ts";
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
import {
  createWasi03ConnectorPipeline,
  evaluateWasi03RuntimeCapability,
  type Wasi03ConnectorPipeline,
  type Wasi03PipelineOptions,
  type Wasi03RuntimeCapability,
} from "./wasi03Streams.ts";

/**
 * Cross-platform WebAssembly plugin host powered by Wasmtime (dual WASI 0.2 on Wasmtime 24+
 * and WASI 0.3 / Component Model on Wasmtime 46+).
 *
 * Security invariants (CLM-82 fail-closed, zero ambient authority):
 * 1. Binary discovery & pre-spawn integrity: delegates discovery/probing to `wasmtimeLocator.ts`
 *    (explicit -> bundled app resources -> `~/.wasmtime/bin` -> `PATH`, zero shell interpolation,
 *    rejecting relative/UNC paths) and enforces `openNoFollow` + `timingSafeEqual` SHA-256
 *    verification immediately before `spawn()` (cached by `(dev, ino, mtimeMs, size)`,
 *    re-hashing on drift).
 * 2. Capability mirroring (ZERO raw `--dir` preopens for BOTH `read_workspace` and `write_workspace`):
 *    - Zero permissions => zero `--dir` preopens, `-S inherit-env=n`, `-S inherit-network=n`,
 *      `-S allow-ip-name-lookup=n`, `-S tcp=n`, `-S udp=n`, `-S http=n`, `-S tls=n`,
 *      `-S nn=n`, `-S config=n`, `-S keyvalue=n`.
 *    - `read_workspace` => host-mediated read-only VFS (`host_vfs_read`, `host_vfs_list`,
 *      `host_vfs_stat`) with ZERO WASI `--dir` preopens.
 *    - `write_workspace` (strictly non-`dev-unsigned`) => host-mediated durable VFS writes
 *      (`host_vfs_write`, `host_vfs_mkdir`, `host_vfs_rename`) with ZERO WASI `--dir` preopens,
 *      per-component `lstat`/`openNoFollow`, `.git`/`.env`/`ExclusionPolicy` blocks, atomic
 *      temp+rename writes, and per-run byte quota (default 8 MiB).
 *    - `embed` => local-only `LocalEmbedder` hostcall (`host_embed`), never triggering model
 *      downloads, with strict batch and text-length caps.
 *    - `kv` => sealed per-plugin KV store (`host_kv_get|set|delete|list`) persisted strictly
 *      through `EncryptedStore` (`SealedDocument`) with zero plaintext on disk.
 *    - `connect_mcp` / `read_web` => raw WASI sockets and WASI HTTP remain strictly disabled;
 *      approved HTTP (`host_http`) and bounded WebSocket (`host_ws_*`) calls are mediated over
 *      NDJSON stdio through Astra's host broker enforcing `judgeResolvedPluginDestination`.
 * 3. Resource, protocol & lifecycle bounds: deterministic Wasmtime fuel (`-W fuel=N`),
 *    governor-clamped linear memory (`-W max-memory-size=min(manifest, governor)` + slot
 *    accounting + `-W trap-on-grow-failure=y`), bounded hostcall concurrency semaphore
 *    (`MAX_IN_FLIGHT_HOSTCALLS = 8`), bounded NDJSON line size (`512 KiB`) & nesting depth
 *    (`MAX_NDJSON_DEPTH = 16`), transient scratch staging (`TransientDirs.scratch` / RAM-backed
 *    private runtime dir, never under sealed `dataDir`), and `WasmActiveProcessRegistry` for
 *    live `<100ms` child termination on publisher key revocation or dev-pin removal.
 */

export const MAX_WASM_PLUGIN_BYTES = MAX_WASM_PLUGIN_BYTES_META;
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
export const MAX_IN_FLIGHT_HOSTCALLS = 8;
export const MAX_NDJSON_DEPTH = 16;
export const MAX_NDJSON_LINE_BYTES = 512 * 1024;
/** Bounded WASI 0.3 async stream backpressure queue cap matching `astra-wasm-host` (`P5-5`). */
export const ASTRA_WASM_STREAM_MAX_QUEUE = 64;
/** Bounded WASI 0.3 concurrent async stream cap matching `astra-wasm-host` (`P5-5`). */
export const ASTRA_WASM_STREAM_MAX_CONCURRENT = 4;
/** Domain separator for host-keyed local `.cwasm` AOT cache keys. */
export const ASTRA_WASM_AOT_CACHE_DOMAIN = "astra-cwasm-v1" as const;
const MAX_QUEUED_HOSTCALLS = 512;
const REVOCATION_SIGKILL_FALLBACK_MS = 25;
const REVOCATION_ABORT_FAILSAFE_MS = 75;
const SIDECAR_HANDSHAKE_TIMEOUT_MS = 2_500;

/**
 * Computes the deterministic host-keyed `.cwasm` AOT cache key matching `hands/astra-wasm-host`:
 * `sha256("astra-cwasm-v1\0<wasmtimeVersion>\0<cpuFeatures>\0<entrySha256>")`.
 *
 * Precompiled `.cwasm` artifacts are ONLY generated locally by `astra-wasm-host` inside an
 * owner-only `0o700` transient cache directory — external/user-supplied `.cwasm` files are
 * unconditionally refused.
 */
export function computeHostAotCacheKey(params: {
  wasmtimeVersion: string;
  cpuFeatures: string;
  entrySha256: string;
}): string {
  const ver = params.wasmtimeVersion.trim();
  const cpu = params.cpuFeatures.trim();
  const sha = params.entrySha256.trim().toLowerCase();
  if (!ver || ver.includes("\0")) {
    throw new Error("Invalid wasmtimeVersion for AOT cache key.");
  }
  if (!cpu || cpu.includes("\0")) {
    throw new Error("Invalid cpuFeatures for AOT cache key.");
  }
  if (!/^[0-9a-f]{64}$/.test(sha)) {
    throw new Error("Invalid entrySha256 (expected 64-character hex) for AOT cache key.");
  }
  return createHash("sha256")
    .update(`${ASTRA_WASM_AOT_CACHE_DOMAIN}\0${ver}\0${cpu}\0${sha}`, "utf8")
    .digest("hex");
}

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

export const inspectWasmBinary = inspectWasmBinaryImpl;
export type {
  WasmBinaryFormat,
  WasmBinaryInspection,
  WasmBinaryInspectionFailure,
};

export interface ParsedWasmtimeVersion {
  version: string;
  major: number;
  minor: number;
  patch: number;
}

/** Parses `wasmtime 51.0.1 (af889753a 2026-12-04)` or `wasmtime-cli 46.0.0`. */
export function parseWasmtimeVersion(output: string): ParsedWasmtimeVersion | null {
  const parsed = parseWasmtimeVersionOutput(output);
  if (!parsed) return null;
  return {
    version: `${parsed.major}.${parsed.minor}.${parsed.patch}`,
    major: parsed.major,
    minor: parsed.minor,
    patch: parsed.patch,
  };
}

export type WasmtimeProbeExecFn = WasmtimeExecFileFn;

export interface ResolveWasmtimeOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  explicitBinaryPath?: string;
  bundledAppDir?: string;
  /** Test hook replacing filesystem regular-file existence check. */
  isRegularFile?: (candidate: string) => boolean;
}

function isUncOrNetworkPath(candidate: string): boolean {
  return isNetworkPath(candidate) || /^(?:\\\\|\/\/)[^\\/\s]/.test(candidate);
}

/**
 * Resolves a local `wasmtime` / `wasmtime.exe` binary via `wasmtimeLocator.ts`.
 * Search order: explicit -> bundled app resources -> `~/.wasmtime/bin` -> `PATH` / standard OS dirs.
 * Rejects UNC/network paths, relative paths, and control characters; fails closed on invalid explicit paths.
 */
export function resolveWasmtimeBinary(
  options: ResolveWasmtimeOptions = {},
): { ok: true; binaryPath: string } | { ok: false; reason: string } {
  const candidate = resolveWasmtimeCandidate({
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.arch !== undefined ? { arch: options.arch } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.explicitBinaryPath !== undefined
      ? { explicitPath: options.explicitBinaryPath }
      : {}),
    ...(options.bundledAppDir !== undefined ? { bundledAppDir: options.bundledAppDir } : {}),
    ...(options.isRegularFile !== undefined ? { isRegularFile: options.isRegularFile } : {}),
  });
  if (!candidate.ok) {
    return { ok: false, reason: candidate.reason };
  }
  return { ok: true, binaryPath: candidate.binaryPath };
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
  return buildScrubbedProbeEnv(platform, env);
}

const probeCache = new Map<string, WasmtimeProbeStatus>();

export function resetWasmtimeProbeCacheForTest(): void {
  probeCache.clear();
  resetWasmtimePreSpawnCacheForTest();
}

export interface ProbeWasmtimeOptions extends ResolveWasmtimeOptions {
  runExecFile?: WasmtimeProbeExecFn;
  expectedSha256?: string;
  checksumManifest?: Readonly<Record<string, string>>;
  requireChecksumPin?: boolean;
  computeSha256?: boolean;
  hashFile?: (filePath: string) => Promise<string>;
  bypassCache?: boolean;
}

/**
 * Probes for a local Wasmtime binary via `locateWasmtime()` (`wasmtimeLocator.ts`) and classifies
 * WASI 0.2 (`>= 24`) vs WASI 0.3 (`>= 46`) readiness.
 *
 * `available` is `true` for Wasmtime `>= 24` so WASI 0.2 plugins execute cleanly on Wasmtime 24..45,
 * while `wasi03Supported` strictly requires Wasmtime `>= 46`.
 */
export async function probeWasmtime(
  options: ProbeWasmtimeOptions = {},
): Promise<WasmtimeProbeStatus> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pinned = (options.explicitBinaryPath ?? env["ASTRA_NAVI_WASMTIME_BIN"] ?? "").trim();
  const bundled = (options.bundledAppDir ?? env["ASTRA_NAVI_RESOURCES_PATH"] ?? "").trim();
  const cacheKey = `${platform}::${pinned}::${bundled}`;
  const useCache =
    !options.bypassCache &&
    options.runExecFile === undefined &&
    options.isRegularFile === undefined &&
    options.env === undefined &&
    options.homeDir === undefined &&
    options.expectedSha256 === undefined &&
    options.checksumManifest === undefined &&
    options.requireChecksumPin === undefined &&
    options.computeSha256 === undefined &&
    options.hashFile === undefined;
  if (useCache) {
    const cached = probeCache.get(cacheKey);
    if (cached) return cached;
  }

  const located = await locateWasmtime({
    platform,
    ...(options.arch !== undefined ? { arch: options.arch } : {}),
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.explicitBinaryPath !== undefined
      ? { explicitPath: options.explicitBinaryPath }
      : {}),
    ...(options.bundledAppDir !== undefined ? { bundledAppDir: options.bundledAppDir } : {}),
    ...(options.expectedSha256 !== undefined ? { expectedSha256: options.expectedSha256 } : {}),
    ...(options.checksumManifest !== undefined
      ? { checksumManifest: options.checksumManifest }
      : {}),
    ...(options.requireChecksumPin !== undefined
      ? { requireChecksumPin: options.requireChecksumPin }
      : {}),
    ...(options.computeSha256 !== undefined ? { computeSha256: options.computeSha256 } : {}),
    requireTarget: "wasi-0.2",
    ...(options.isRegularFile !== undefined ? { isRegularFile: options.isRegularFile } : {}),
    ...(options.runExecFile !== undefined ? { runExecFile: options.runExecFile } : {}),
    ...(options.hashFile !== undefined ? { hashFile: options.hashFile } : {}),
  });

  const checkedAt = new Date().toISOString();

  if (!located.found || !located.binaryPath || !located.parsedVersion) {
    const status = createUnavailableWasmtimeProbeStatus(
      located.reason ??
        `Wasmtime ${MIN_WASMTIME_WASI02_MAJOR}+ is unavailable on this host.`,
      {
        binaryPath: located.binaryPath,
        version: located.version,
        majorVersion: located.parsedVersion?.major ?? null,
        checkedAt,
      },
    );
    if (useCache) probeCache.set(cacheKey, status);
    return status;
  }

  if (located.checksumVerified === false) {
    const status = createUnavailableWasmtimeProbeStatus(
      located.reason ?? "Wasmtime binary SHA-256 verification failed.",
      {
        binaryPath: located.binaryPath,
        version: located.version,
        majorVersion: located.parsedVersion.major,
        checkedAt,
      },
    );
    if (useCache) probeCache.set(cacheKey, status);
    return status;
  }

  const major = located.parsedVersion.major;
  const version = `${located.parsedVersion.major}.${located.parsedVersion.minor}.${located.parsedVersion.patch}`;
  const wasi02Supported = major >= MIN_WASMTIME_WASI02_MAJOR;
  const wasi03Supported = major >= MIN_WASMTIME_WASI03_MAJOR;
  if (located.sha256 && options.hashFile === undefined) {
    recordWasmtimeBinaryDigest(located.binaryPath, located.sha256);
  }

  const status: WasmtimeProbeStatus = {
    available: wasi02Supported,
    binaryPath: located.binaryPath,
    version,
    majorVersion: major,
    wasi02Supported,
    wasi03Supported,
    reason: wasi03Supported
      ? null
      : wasi02Supported
        ? `Wasmtime ${version} supports WASI 0.2 plugins; Wasmtime ${MIN_WASMTIME_WASI03_MAJOR}+ is required for WASI 0.3 plugins.`
        : `Wasmtime ${version} is too old (Wasmtime ${MIN_WASMTIME_WASI02_MAJOR}+ required for WASI 0.2, ${MIN_WASMTIME_WASI03_MAJOR}+ for WASI 0.3).`,
    checkedAt,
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
  /** Raw `--dir` preopens are unconditionally prohibited; pass `[]` (or omit). */
  preopens?: readonly WasmPreopenMount[];
  fuel: number;
  memoryBytes: number;
  timeoutMs: number;
  /** WASI execution target (`"wasi-0.2"` => `-S p3=n`; `"wasi-0.3"` => `-S p3=y -W component-model-async=y`). */
  wasiTarget?: WasmWasiTarget;
  /** Optional detected Wasmtime major version (omits p3 flags on Wasmtime 24..41 running WASI 0.2). */
  wasmtimeMajorVersion?: number;
  maxWasmStackBytes?: number;
  maxResources?: number;
  maxIoSizeBytes?: number;
  maxComponentHandles?: number;
}

/**
 * Builds deterministic, fail-closed `wasmtime run` CLI arguments supporting BOTH stable
 * WASI 0.2 (`"wasi-0.2"`) and WASI 0.3 (`"wasi-0.3"`).
 *
 * Preserves 100% of CLM-82 zero ambient authority: ZERO `--dir` preopens are ever emitted
 * (all workspace reads AND writes go through host-mediated `WasmPluginVfs`), and raw WASI
 * networking (`inherit-network`, `allow-ip-name-lookup`, `tcp`, `udp`, `http`, `tls`), host
 * environment inheritance (`inherit-env`), and WASI `nn`/`config`/`keyvalue` are ALWAYS disabled.
 */
export function buildWasmtimeRunArgs(options: BuildWasmtimeRunArgsOptions): string[] {
  const wasiTarget: WasmWasiTarget = options.wasiTarget ?? DEFAULT_WASM_WASI_TARGET;
  const enableP3 = wasiTarget === "wasi-0.3";
  const supportsP3Flags =
    options.wasmtimeMajorVersion === undefined || options.wasmtimeMajorVersion >= 42;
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

  const rawPreopens = options.preopens ?? [];
  if (rawPreopens.length > 0) {
    const first = rawPreopens[0];
    throw new Error(
      `Refused unsafe Wasmtime --dir preopen ("${first?.guestPath ?? "unknown"}"): raw directory preopens are disabled; all workspace reads and writes must use host-mediated VFS.`,
    );
  }

  const args: string[] = [
    "run",
    // Disable host-global ~/.cache/wasmtime writes (works in unshare/read-only HOME and avoids cross-plugin cache leaks).
    "-C",
    "cache=n",
    // WASI 0.2 / 0.3 CLI stdio only; zero ambient authority (CLM-82).
    "-S",
    "cli=y",
    ...(enableP3 || supportsP3Flags ? ["-S", enableP3 ? "p3=y" : "p3=n"] : []),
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
    ...(enableP3 || supportsP3Flags
      ? ["-W", enableP3 ? "component-model-async=y" : "component-model-async=n"]
      : []),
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
    "--",
    options.wasmFilePath,
  ];
  return args;
}

// =========================================================================
// NDJSON Frame Bounds, Hostcall Concurrency Semaphore & Live Process Registry
// =========================================================================

/**
 * Iterative O(n) JSON nesting depth validator executed BEFORE `JSON.parse()` so deeply nested
 * JSON bombs (e.g. 32+ or 100k nested brackets/braces) are rejected without stack recursion.
 */
export function measureJsonNestingDepth(
  input: string,
  maxDepth: number = MAX_NDJSON_DEPTH,
): { ok: true; peakDepth: number } | { ok: false; exceededDepth: number } {
  let inString = false;
  let escaped = false;
  let depth = 0;
  let peakDepth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 0x5c /* \\ */) {
        escaped = true;
      } else if (ch === 0x22 /* " */) {
        inString = false;
      }
      continue;
    }
    if (ch === 0x22 /* " */) {
      inString = true;
    } else if (ch === 0x7b /* { */ || ch === 0x5b /* [ */) {
      depth += 1;
      if (depth > peakDepth) peakDepth = depth;
      if (depth > maxDepth) {
        return { ok: false, exceededDepth: depth };
      }
    } else if (ch === 0x7d /* } */ || ch === 0x5d /* ] */) {
      if (depth > 0) depth -= 1;
    }
  }
  return { ok: true, peakDepth };
}

export type BoundedNdjsonParseResult =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: "not_object" | "invalid_json" | "line_too_large" | "depth_exceeded"; error?: string };

/**
 * Validates byte size (`MAX_NDJSON_LINE_BYTES`) and nesting depth (`MAX_NDJSON_DEPTH`) BEFORE
 * calling `JSON.parse()` on a guest NDJSON line.
 */
export function parseBoundedNdjsonFrame(
  rawLine: string,
  limits: { maxDepth?: number; maxLineBytes?: number } = {},
): BoundedNdjsonParseResult {
  const maxLineBytes = limits.maxLineBytes ?? MAX_NDJSON_LINE_BYTES;
  const maxDepth = limits.maxDepth ?? MAX_NDJSON_DEPTH;
  if (Buffer.byteLength(rawLine, "utf8") > maxLineBytes) {
    return {
      ok: false,
      reason: "line_too_large",
      error: `Plugin NDJSON frame exceeded maximum line size (${maxLineBytes} bytes).`,
    };
  }
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("{")) {
    return { ok: false, reason: "not_object" };
  }
  const depthCheck = measureJsonNestingDepth(trimmed, maxDepth);
  if (!depthCheck.ok) {
    return {
      ok: false,
      reason: "depth_exceeded",
      error: `Plugin NDJSON frame exceeded maximum nesting depth (${maxDepth}).`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: "not_object" };
  }
  return { ok: true, value: parsed as Record<string, unknown> };
}

/**
 * Bounded concurrency semaphore capping simultaneous in-flight async hostcalls per WASM run
 * (`MAX_IN_FLIGHT_HOSTCALLS = 8`) while queueing bounded bursts cleanly.
 */
export class HostcallConcurrencySemaphore {
  private readonly maxConcurrent: number;
  private readonly maxQueued: number;
  private active = 0;
  private peak = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(
    maxConcurrent: number = MAX_IN_FLIGHT_HOSTCALLS,
    maxQueued: number = MAX_QUEUED_HOSTCALLS,
  ) {
    this.maxConcurrent = Math.max(1, Math.trunc(maxConcurrent));
    this.maxQueued = Math.max(this.maxConcurrent, Math.trunc(maxQueued));
  }

  get currentActive(): number {
    return this.active;
  }

  get peakInFlight(): number {
    return this.peak;
  }

  get queuedCount(): number {
    return this.waiters.length;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      if (this.waiters.length >= this.maxQueued) {
        throw new Error(`WASM hostcall queue limit exceeded (${this.maxQueued} pending calls).`);
      }
      await new Promise<void>((resolvePermit) => {
        this.waiters.push(resolvePermit);
      });
    }
    this.active += 1;
    if (this.active > this.peak) this.peak = this.active;
    try {
      return await fn();
    } finally {
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

export interface TrackedWasmProcess {
  runId: string;
  pluginId: string;
  trustTier: WasmPluginTrustTier;
  publisherKeyId?: string;
  publisherFingerprintSha256?: string;
  pid?: number;
  startedAtMs: number;
  abort: (reason: string) => Promise<void>;
}

export interface WasmProcessAbortResult {
  matched: number;
  killed: number;
  elapsedMs: number;
  pluginIds: string[];
}

/**
 * Tracks active spawned Wasmtime child processes keyed by `pluginId`, `publisherKeyId`, and
 * `publisherFingerprintSha256` so revoking a community key, removing a key, or unpinning a
 * `dev-unsigned` plugin immediately terminates every matching live worker (`SIGTERM` -> fast
 * `SIGKILL` fallback) in `<100ms`.
 */
export class WasmActiveProcessRegistry {
  private readonly active = new Map<string, TrackedWasmProcess>();

  get size(): number {
    return this.active.size;
  }

  list(): ReadonlyArray<Omit<TrackedWasmProcess, "abort">> {
    return [...this.active.values()].map(({ abort: _abort, ...meta }) => {
      void _abort;
      return meta;
    });
  }

  register(entry: TrackedWasmProcess): () => void {
    this.active.set(entry.runId, entry);
    return () => {
      this.active.delete(entry.runId);
    };
  }

  private async abortMatching(
    predicate: (entry: TrackedWasmProcess) => boolean,
    reason: string,
  ): Promise<WasmProcessAbortResult> {
    const startMs = Date.now();
    const matches = [...this.active.values()].filter(predicate);
    const pluginIds = [...new Set(matches.map((m) => m.pluginId))];
    if (matches.length === 0) {
      return { matched: 0, killed: 0, elapsedMs: Date.now() - startMs, pluginIds: [] };
    }
    let killed = 0;
    await Promise.allSettled(
      matches.map(async (entry) => {
        try {
          await entry.abort(reason);
          killed += 1;
        } finally {
          this.active.delete(entry.runId);
        }
      }),
    );
    return {
      matched: matches.length,
      killed,
      elapsedMs: Date.now() - startMs,
      pluginIds,
    };
  }

  async abortByPublisherKey(
    identifier: string | { keyId?: string; fingerprintSha256?: string },
    reason = "Publisher key was revoked.",
  ): Promise<WasmProcessAbortResult> {
    const keyId =
      typeof identifier === "string"
        ? identifier.trim()
        : (identifier.keyId?.trim() ?? "");
    const fingerprint =
      typeof identifier === "string"
        ? identifier.trim().toLowerCase()
        : (identifier.fingerprintSha256?.trim().toLowerCase() ?? "");
    if (!keyId && !fingerprint) {
      return { matched: 0, killed: 0, elapsedMs: 0, pluginIds: [] };
    }
    return this.abortMatching((entry) => {
      if (keyId && entry.publisherKeyId === keyId) return true;
      if (
        fingerprint &&
        entry.publisherFingerprintSha256 &&
        entry.publisherFingerprintSha256.toLowerCase() === fingerprint
      ) {
        return true;
      }
      return false;
    }, reason);
  }

  async abortByPluginId(
    pluginId: string,
    reason = "Plugin authorization was revoked.",
  ): Promise<WasmProcessAbortResult> {
    const clean = pluginId.trim();
    if (!clean) {
      return { matched: 0, killed: 0, elapsedMs: 0, pluginIds: [] };
    }
    return this.abortMatching((entry) => entry.pluginId === clean, reason);
  }

  async abortAll(reason = "WASM plugin host shutting down."): Promise<WasmProcessAbortResult> {
    return this.abortMatching(() => true, reason);
  }
}

/** Process-wide fallback registry for standalone `executeWasmPlugin()` / `PluginSandbox` callers. */
export const defaultWasmActiveProcessRegistry = new WasmActiveProcessRegistry();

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
  /** Optional Phase v5.4 Verus/Dafny + Quint proof-carrying bundle (mandatory when `trustTier === "verified-proof-carrying"`). */
  proofCarryingBundle?: ProofCarryingWasiBundle | null;
  /** Trusted Ed25519 proof-authority public keys PEM for `"verified-proof-carrying"` verification. */
  proofAuthorityPublicKeysPem?: readonly string[];
  /** Optional revoked proof certificate IDs for `"verified-proof-carrying"` verification. */
  revokedProofCertIds?: readonly string[];
  /** Optional revoked proof-authority key fingerprints for `"verified-proof-carrying"` verification. */
  revokedProofAuthorityFingerprints?: readonly string[];
  /** Mandatory Ed25519 plugin signature when executing at `"verified-proof-carrying"` tier. */
  pluginSignature?: string | null;
  /** Trusted Ed25519 plugin signing public keys when executing at `"verified-proof-carrying"` tier. */
  pluginTrustedPublicKeysPem?: readonly string[];
  /** Optional raw manifest.json bytes for exact manifest SHA-256 verification under `"verified-proof-carrying"`. */
  manifestBytes?: Uint8Array;
  /** Optional raw Verus/Dafny proof artifact bytes to cross-check before Wasmtime spawn. */
  proofArtifactBytes?: Uint8Array;
  /** Optional raw Quint specification bytes to cross-check before Wasmtime spawn. */
  quintSpecBytes?: Uint8Array;
  /** Optional raw Quint trace bytes to cross-check before Wasmtime spawn. */
  quintTraceBytes?: Uint8Array;
  /** Verified signing publisher key ID (for live revocation kill tracking). */
  publisherKeyId?: string;
  /** Verified signing publisher key fingerprint (for live revocation kill tracking). */
  publisherFingerprintSha256?: string;
  /** Optional host override that can disable `host_kv_*` even when manifest declares `"kv"` (default true when declared). */
  allowKv?: boolean;
  /** Optional per-run VFS cumulative write byte cap (defaults to 8 MiB). */
  vfsMaxWriteBytesPerRun?: number;
  /** Optional single-file VFS write byte cap (defaults to 4 MiB). */
  vfsMaxWriteFileBytes?: number;
  /** Optional `TransientDirs` providing `.scratch` for ephemeral `.wasm` staging (never under `dataDir`). */
  transientDirs?: Pick<TransientDirs, "scratch"> | null;
  /** Optional explicit transient scratch root path (must lie outside `dataDir` / `privateDirs`). */
  transientScratchDir?: string;
  /** Optional active WASM process registry for live revocation kill (`<100ms`). */
  activeProcessRegistry?: WasmActiveProcessRegistry;
  /** Optional bundled app resources directory for locating packaged `wasmtime`. */
  bundledAppDir?: string;
  /** Optional pinned 64-hex SHA-256 digest enforced on the Wasmtime binary via `openNoFollow` + `timingSafeEqual` before `spawn()`. */
  expectedWasmtimeSha256?: string;
  /** Optional checksum manifest mapping `"<version>:<platform>-<arch>"` / `"<platform>-<arch>"` / `"<platform>"` to pinned SHA-256 digests. */
  wasmtimeChecksumManifest?: Readonly<Record<string, string>>;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  wasmtimeBin?: string;
  probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  /** Optional explicit path to the lean Rust `astra-wasm-host` sidecar binary. */
  astraWasmHostBin?: string;
  /** Optional pinned 64-hex SHA-256 digest enforced on `astra-wasm-host` via `openNoFollow` + `timingSafeEqual`. */
  expectedAstraWasmHostSha256?: string;
  /** Optional checksum manifest for `astra-wasm-host` sidecar binaries. */
  astraWasmHostChecksumManifest?: Readonly<Record<string, string>>;
  /** Optional testable override for `locateAstraWasmHost()`. */
  probeAstraWasmHost?: () => Promise<AstraWasmHostLocatorResult>;
  /** Prefer `astra-wasm-host` sidecar when available (default `true`), falling back seamlessly to `wasmtime` CLI. */
  preferSidecar?: boolean;
  /** Optional `0o700` transient cache directory for host-keyed `.cwasm` AOT caching (must lie outside `dataDir`). */
  aotCacheDir?: string;
  signal?: AbortSignal;
}

export interface WasmHostSidecarInfo {
  used: boolean;
  binaryPath: string | null;
  version: string | null;
  aotCacheHit?: boolean;
  aotCacheKey?: string | null;
  protocol?: string;
}

export interface WasmPluginExecutionOutcome {
  ok: boolean;
  blocked: boolean;
  timedOut: boolean;
  isolated: boolean;
  sandboxBackend: "wasmtime" | "none";
  hostSidecar?: WasmHostSidecarInfo;
  trustTier?: WasmPluginTrustTier;
  wasiTarget?: WasmWasiTarget;
  effectiveMemoryBytes?: number;
  peakInFlightHostcalls?: number;
  result?: unknown;
  output?: unknown;
  stdout?: string;
  stderr?: string;
  reason?: string;
  error?: string;
  cancelled?: boolean;
  netEvents: PluginNetBrokerEvent[];
}

interface WasmSpawnOutcome {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  outputExceeded: boolean;
  hostCallBlocked: boolean;
  protocolViolation: string | null;
  revokedReason: string | null;
  peakInFlightHostcalls: number;
  finalFrame: { ok?: boolean; result?: unknown; error?: string } | null;
  spawnError?: string;
  aotCacheHit?: boolean;
  aotCacheKey?: string | null;
}

async function validateTransientAotCacheDir(options: {
  rawDir: string;
  policyContext: PolicyContext;
  encryptedStore?: EncryptedStore | null;
}): Promise<{ ok: true; dir: string } | { ok: false; reason: string }> {
  const clean = options.rawDir.trim();
  if (!clean || !isAbsolute(clean) || clean.includes("\0") || isUncOrNetworkPath(clean)) {
    return { ok: false, reason: "AOT cache directory must be an absolute local path." };
  }
  const resolved = resolve(clean);
  const protectedDirs = new Set<string>(
    (options.policyContext.privateDirs ?? []).filter(
      (d): d is string => typeof d === "string" && d.trim().length > 1,
    ),
  );
  if (options.encryptedStore?.dataDir) {
    protectedDirs.add(options.encryptedStore.dataDir);
  }
  for (const priv of protectedDirs) {
    if (await isInsideDataDir(resolved, priv)) {
      return {
        ok: false,
        reason:
          "Refused AOT .cwasm cache directory inside sealed dataDir/privateDirs; cache must live in owner-only 0700 transient storage.",
      };
    }
  }
  try {
    let exists = false;
    try {
      await lstat(resolved);
      exists = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (!exists) {
      await mkdir(resolved, { recursive: true, mode: 0o700 });
    }
    await assertOwnStagingDir(resolved);
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
  return { ok: true, dir: resolved };
}

async function executeViaAstraWasmHostSidecar(params: {
  sidecarBinaryPath: string;
  wasmtimeBinaryPath: string;
  wasmFilePath: string;
  activeScratchDir: string;
  aotCacheDir?: string;
  platform: NodeJS.Platform;
  runId: string;
  pluginId: string;
  trustTier: WasmPluginTrustTier;
  publisherKeyId?: string;
  publisherFingerprintSha256?: string;
  wasiTarget: WasmWasiTarget;
  fuel: number;
  memoryBytes: number;
  timeoutMs: number;
  maxStdoutBytes: number;
  maxStderrBytes: number;
  invokePayload: Record<string, unknown>;
  processRegistry: WasmActiveProcessRegistry;
  hostcallSemaphore: HostcallConcurrencySemaphore;
  wsManager: WasmPluginWsManager;
  signal?: AbortSignal;
  dispatchHostFrame: (
    parsed: Record<string, unknown>,
    reply: (resp: unknown) => void,
    trackPromise: (p: Promise<void>) => void,
  ) => boolean;
}): Promise<WasmSpawnOutcome> {
  const token = randomBytes(32).toString("hex");
  const nonce = randomBytes(16).toString("hex");
  const useFd3 = process.platform !== "win32";
  const sidecarArgs: string[] = [
    "serve",
    ...(useFd3 ? ["--auth-fd", "3"] : []),
    "--wasmtime-bin",
    params.wasmtimeBinaryPath,
    ...(params.aotCacheDir ? ["--cache-dir", params.aotCacheDir] : []),
    "--protocol",
    "ndjson",
  ];
  const childEnv = buildCleanWasmHostEnv(params.platform);
  if (!useFd3) {
    childEnv["ASTRA_WASM_HOST_AUTH_TOKEN"] = token;
  }

  return new Promise<WasmSpawnOutcome>((resolveSpawn) => {
    const child = spawn(params.sidecarBinaryPath, sidecarArgs, {
      cwd: params.activeScratchDir,
      env: childEnv,
      stdio: useFd3 ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const childStdin = child.stdin;
    const childStdout = child.stdout;
    const childStderr = child.stderr;
    if (!childStdin || !childStdout || !childStderr) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      resolveSpawn({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        outputExceeded: false,
        hostCallBlocked: false,
        protocolViolation: null,
        revokedReason: null,
        peakInFlightHostcalls: 0,
        finalFrame: null,
        spawnError: "Failed attaching stdio pipes to astra-wasm-host sidecar.",
      });
      return;
    }

    if (useFd3) {
      const authPipe = child.stdio[3] as Writable | null | undefined;
      if (authPipe) {
        authPipe.on("error", () => undefined);
        authPipe.end(`${token}\n`);
      }
    }

    let lineBuffer = "";
    let stderrText = "";
    let stderrBytes = 0;
    let guestStdout = "";
    let guestStderr = "";
    let guestExitCode: number | null = null;
    let timedOut = false;
    let outputExceeded = false;
    let hostCallBlocked = false;
    let protocolViolation: string | null = null;
    let revokedReason: string | null = null;
    let finalFrame: { ok?: boolean; result?: unknown; error?: string } | null = null;
    let aotCacheHit = false;
    let aotCacheKey: string | null = null;
    let authenticated = false;
    let execResolved = false;
    let settled = false;
    let exited = false;
    const exitWaiters = new Set<() => void>();
    const inFlightHostCalls = new Set<Promise<void>>();

    const notifyExited = (): void => {
      if (exited) return;
      exited = true;
      for (const w of exitWaiters) w();
      exitWaiters.clear();
    };

    const writeControl = (obj: Record<string, unknown>): void => {
      if (!settled && !exited && !childStdin.destroyed && !childStdin.writableEnded) {
        childStdin.write(`${JSON.stringify(obj)}\n`);
      }
    };

    const terminateFast = (sig: NodeJS.Signals): void => {
      params.wsManager.closeAll();
      try {
        if (!childStdin.destroyed) childStdin.destroy();
      } catch {
        // ignore
      }
      try {
        child.kill(sig);
      } catch {
        try {
          child.kill();
        } catch {
          // already gone
        }
      }
    };

    const abortForRevocation = (reason: string): Promise<void> => {
      if (!revokedReason) revokedReason = reason;
      if (exited || settled || child.exitCode !== null || child.signalCode !== null) {
        notifyExited();
        return Promise.resolve();
      }
      return new Promise<void>((resolveAbort) => {
        let done = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
        let failsafeTimer: ReturnType<typeof setTimeout> | null = null;
        const finishAbort = (): void => {
          if (done) return;
          done = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          if (failsafeTimer) clearTimeout(failsafeTimer);
          exitWaiters.delete(finishAbort);
          resolveAbort();
        };
        exitWaiters.add(finishAbort);
        // Send authenticated sidecar abort command first for clean <100ms worker kill + stream cleanup.
        writeControl({
          kind: "abort",
          id: `abort-${params.runId}`,
          runId: params.runId,
          reason,
        });
        fallbackTimer = setTimeout(() => {
          if (!exited && child.exitCode === null && child.signalCode === null) {
            terminateFast("SIGKILL");
          }
        }, REVOCATION_SIGKILL_FALLBACK_MS);
        failsafeTimer = setTimeout(() => {
          if (!exited && child.exitCode === null && child.signalCode === null) {
            terminateFast("SIGKILL");
          }
          finishAbort();
        }, REVOCATION_ABORT_FAILSAFE_MS);
      });
    };

    const unregisterProcess = params.processRegistry.register({
      runId: params.runId,
      pluginId: params.pluginId,
      trustTier: params.trustTier,
      ...(params.publisherKeyId ? { publisherKeyId: params.publisherKeyId } : {}),
      ...(params.publisherFingerprintSha256
        ? { publisherFingerprintSha256: params.publisherFingerprintSha256 }
        : {}),
      ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
      startedAtMs: Date.now(),
      abort: abortForRevocation,
    });

    const finish = (
      exitCode: number | null,
      sig: NodeJS.Signals | null,
      spawnError?: string,
    ): void => {
      if (settled) return;
      settled = true;
      notifyExited();
      unregisterProcess();
      clearTimeout(handshakeTimer);
      clearTimeout(killTimer);
      params.signal?.removeEventListener("abort", onAbort);
      params.wsManager.closeAll();
      resolveSpawn({
        exitCode: guestExitCode ?? exitCode,
        signal: sig,
        stdout: guestStdout,
        stderr: guestStderr || stderrText,
        timedOut,
        outputExceeded,
        hostCallBlocked,
        protocolViolation,
        revokedReason,
        peakInFlightHostcalls: params.hostcallSemaphore.peakInFlight,
        finalFrame,
        aotCacheHit,
        aotCacheKey,
        ...(spawnError ? { spawnError } : {}),
      });
    };

    const handshakeTimer = setTimeout(() => {
      if (!authenticated) {
        terminateFast("SIGKILL");
        finish(null, null, "astra-wasm-host sidecar handshake timed out.");
      }
    }, SIDECAR_HANDSHAKE_TIMEOUT_MS);

    const killTimer = setTimeout(() => {
      timedOut = true;
      writeControl({
        kind: "abort",
        id: `timeout-${params.runId}`,
        runId: params.runId,
        reason: `Plugin execution timed out after ${params.timeoutMs}ms.`,
      });
      setTimeout(() => {
        if (!exited) terminateFast("SIGKILL");
      }, 30);
    }, params.timeoutMs + 750);

    const onAbort = (): void => {
      writeControl({
        kind: "abort",
        id: `sig-${params.runId}`,
        runId: params.runId,
        reason: "Run aborted by caller AbortSignal.",
      });
      setTimeout(() => {
        if (!exited) terminateFast("SIGKILL");
      }, 25);
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
      } else {
        params.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const handleControlLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }
      const kind = msg["kind"];
      if (!authenticated) {
        if (kind === "hello_ok" && msg["ok"] === true && msg["nonce"] === nonce) {
          authenticated = true;
          clearTimeout(handshakeTimer);
          writeControl({
            kind: "exec",
            runId: params.runId,
            pluginId: params.pluginId,
            ...(params.publisherKeyId ? { publisherKeyId: params.publisherKeyId } : {}),
            wasmFilePath: params.wasmFilePath,
            wasmtimeBin: params.wasmtimeBinaryPath,
            wasiTarget: params.wasiTarget,
            fuel: params.fuel,
            memoryBytes: params.memoryBytes,
            timeoutMs: params.timeoutMs,
            maxStdoutBytes: params.maxStdoutBytes,
            maxStderrBytes: params.maxStderrBytes,
            useAotCache: Boolean(params.aotCacheDir),
            ...(params.aotCacheDir ? { cacheDir: params.aotCacheDir } : {}),
            preopens: [],
            invokePayload: params.invokePayload,
          });
          return;
        }
        const err = typeof msg["error"] === "string" ? msg["error"] : "Sidecar authentication failed.";
        terminateFast("SIGKILL");
        finish(null, null, err);
        return;
      }

      if (kind === "guest_hostcall") {
        const frame = msg["frame"];
        if (typeof frame === "object" && frame !== null && !Array.isArray(frame)) {
          params.dispatchHostFrame(
            frame as Record<string, unknown>,
            (resp) => {
              if (
                resp &&
                typeof resp === "object" &&
                (resp as { blocked?: unknown }).blocked === true
              ) {
                hostCallBlocked = true;
              }
              writeControl({ kind: "host_reply", runId: params.runId, frame: resp });
            },
            (p) => {
              inFlightHostCalls.add(p);
              void p.finally(() => inFlightHostCalls.delete(p));
            },
          );
        }
        return;
      }

      if (kind === "abort_ok") {
        writeControl({ kind: "shutdown" });
        if (!childStdin.destroyed && !childStdin.writableEnded) {
          childStdin.end();
        }
        return;
      }

      if (kind === "exec_result") {
        execResolved = true;
        if (msg["ok"] === false) {
          const errMsg =
            typeof msg["error"] === "string" ? msg["error"] : "astra-wasm-host rejected execution.";
          if (msg["blocked"] === true) {
            protocolViolation = errMsg;
            hostCallBlocked = true;
          } else {
            guestStderr = errMsg;
          }
        } else {
          guestExitCode = typeof msg["exitCode"] === "number" ? msg["exitCode"] : null;
          guestStdout = typeof msg["stdout"] === "string" ? msg["stdout"] : "";
          guestStderr = typeof msg["stderr"] === "string" ? msg["stderr"] : "";
          if (msg["timedOut"] === true) timedOut = true;
          if (msg["outputExceeded"] === true) outputExceeded = true;
          if (typeof msg["protocolViolation"] === "string" && msg["protocolViolation"]) {
            protocolViolation = msg["protocolViolation"];
            hostCallBlocked = true;
          }
          if (msg["aotCacheHit"] === true) aotCacheHit = true;
          if (typeof msg["aotCacheKey"] === "string") aotCacheKey = msg["aotCacheKey"];
          const ff = msg["finalFrame"];
          if (typeof ff === "object" && ff !== null && !Array.isArray(ff)) {
            const ffObj = ff as Record<string, unknown>;
            finalFrame = {
              ok: ffObj["ok"] === true,
              ...(ffObj["result"] !== undefined ? { result: ffObj["result"] } : {}),
              ...(typeof ffObj["error"] === "string" ? { error: ffObj["error"] } : {}),
            };
          }
        }
        writeControl({ kind: "shutdown" });
        if (!childStdin.destroyed && !childStdin.writableEnded) {
          childStdin.end();
        }
      }
    };

    childStdout.on("data", (chunk: Buffer) => {
      lineBuffer += chunk.toString("utf8");
      let nl = lineBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = lineBuffer.slice(0, nl);
        lineBuffer = lineBuffer.slice(nl + 1);
        handleControlLine(line);
        nl = lineBuffer.indexOf("\n");
      }
    });

    childStderr.on("data", (chunk: Buffer) => {
      if (stderrBytes >= params.maxStderrBytes) return;
      const remaining = params.maxStderrBytes - stderrBytes;
      const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrBytes += slice.byteLength;
      stderrText += slice.toString("utf8");
    });

    childStdin.on("error", () => undefined);
    child.on("exit", () => notifyExited());
    child.on("error", (err) => finish(null, null, err.message));
    child.on("close", (code, sig) => {
      notifyExited();
      if (lineBuffer.trim()) {
        handleControlLine(lineBuffer);
        lineBuffer = "";
      }
      void Promise.allSettled([...inFlightHostCalls]).finally(() => {
        if (!execResolved && !revokedReason && !timedOut && !protocolViolation && !authenticated) {
          finish(code, sig, stderrText.trim() || "astra-wasm-host exited before hello handshake.");
        } else {
          finish(code, sig);
        }
      });
    });

    // Send authenticated hello frame as the very first message (token never on argv!).
    writeControl({ kind: "hello", token, nonce });
  });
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

function resolveChecksumManifestDigest(
  manifest: Readonly<Record<string, string>> | undefined,
  version: string | null,
  platform: NodeJS.Platform,
  arch: string,
): string | undefined {
  if (!manifest) return undefined;
  const keys = [
    ...(version ? [`${version}:${platform}-${arch}`] : []),
    `${platform}-${arch}`,
    platform,
  ];
  for (const key of keys) {
    const val = manifest[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim().toLowerCase();
    }
  }
  return undefined;
}

interface PreparedWasmStaging {
  runDir: string;
  wasmFilePath: string;
  privateRuntimeDir: PrivateRuntimeDir | null;
}

async function assertOwnStagingDir(dir: string): Promise<void> {
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`Refused WASM transient scratch path "${dir}": not a plain directory.`);
  }
  if (typeof process.getuid === "function") {
    if (info.uid !== process.getuid()) {
      throw new Error(`Refused WASM transient scratch path "${dir}": belongs to another user.`);
    }
    if ((info.mode & 0o077) !== 0) {
      throw new Error(
        `Refused WASM transient scratch path "${dir}": permissions 0${(info.mode & 0o777).toString(8)} expose scratch to other users (expected 0700).`,
      );
    }
  }
}

/**
 * Stages the verified `.wasm` bytes inside `TransientDirs.scratch` (or the repo's canonical
 * RAM-backed / user-private runtime scratch helper `privateRuntimeDirSync`), failing closed
 * if the staging location would ever fall inside sealed `dataDir` or any `privateDir`.
 */
async function stageWasmInTransientScratch(options: {
  entryBytes: Uint8Array;
  transientDirs?: Pick<TransientDirs, "scratch"> | null;
  transientScratchDir?: string;
  policyContext: PolicyContext;
  encryptedStore?: EncryptedStore | null;
  workspaceDir?: string;
}): Promise<PreparedWasmStaging> {
  const protectedDirs = new Set<string>();
  const resolvedTransientScratch =
    !options.transientScratchDir?.trim() && options.transientDirs?.scratch?.trim()
      ? resolve(options.transientDirs.scratch.trim())
      : null;
  const isCanonicalTransientScratch =
    resolvedTransientScratch !== null &&
    basename(resolvedTransientScratch) === "scratch" &&
    /^i-\d+-[0-9a-f]{8}$/.test(basename(dirname(resolvedTransientScratch)));
  for (const d of options.policyContext.privateDirs ?? []) {
    if (typeof d !== "string" || d.trim().length <= 1) continue;
    const trimmedDir = d.trim();
    // `AstraDaemon.getPrivateDirs()` includes `TransientDirs.scratch` so guest tools cannot
    // inspect Astra's own scratch folder. Do not reject the host's own canonical `TransientDirs`
    // scratch handle against itself, while still blocking `dataDir`, exports, and all other private dirs.
    if (isCanonicalTransientScratch && resolve(trimmedDir) === resolvedTransientScratch) {
      continue;
    }
    protectedDirs.add(trimmedDir);
  }
  if (options.encryptedStore?.dataDir) {
    protectedDirs.add(options.encryptedStore.dataDir);
  }

  const explicitScratchBase = (
    options.transientScratchDir?.trim() ||
    options.transientDirs?.scratch?.trim() ||
    ""
  );

  let stagingParent: string;
  let privateRuntimeDir: PrivateRuntimeDir | null = null;
  if (explicitScratchBase) {
    if (!isAbsolute(explicitScratchBase) || explicitScratchBase.includes("\0")) {
      throw new Error("Transient WASM scratch directory must be a valid absolute local path.");
    }
    stagingParent = join(resolve(explicitScratchBase), "wasm-sbox");
  } else {
    const anchor =
      options.encryptedStore?.dataDir ??
      options.workspaceDir ??
      options.policyContext.workspace ??
      process.cwd();
    privateRuntimeDir = privateRuntimeDirSync(anchor, "wasm-sbox");
    stagingParent = privateRuntimeDir.path;
  }

  for (const dataDir of protectedDirs) {
    if (await isInsideDataDir(stagingParent, dataDir)) {
      throw new Error(
        "Refused staging WebAssembly plugin inside sealed dataDir; transient scratch must live outside private data folders.",
      );
    }
  }

  if (privateRuntimeDir) {
    await ensurePrivateRuntimeDir(privateRuntimeDir);
  } else {
    const resolvedBase = resolve(explicitScratchBase);
    for (const dir of [resolvedBase, stagingParent]) {
      let exists = false;
      try {
        await lstat(dir);
        exists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
      if (!exists) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
      }
      await assertOwnStagingDir(dir);
    }
  }

  const runDir = join(stagingParent, `run-${randomBytes(8).toString("hex")}`);
  await mkdir(runDir, { recursive: false, mode: 0o700 });
  const wasmFilePath = join(runDir, "plugin.wasm");
  try {
    const handle = await openNoFollow(
      wasmFilePath,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    try {
      await handle.chmod(0o600).catch(() => undefined);
      await handle.writeFile(options.entryBytes);
    } finally {
      await handle.close();
    }
  } catch (err) {
    await rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  return { runDir, wasmFilePath, privateRuntimeDir };
}

/**
 * Executes a verified WebAssembly plugin inside Wasmtime (WASI 0.2 on Wasmtime 24+,
 * WASI 0.3 on Wasmtime 46+) with ZERO `--dir` preopens, host-mediated VFS reads & writes,
 * pre-spawn `openNoFollow` SHA-256 verification, bounded hostcall concurrency, bounded NDJSON
 * parsing, transient scratch staging, and live revocation kill tracking.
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

  const trustTier: WasmPluginTrustTier = options.trustTier ?? "first-party";
  const envProofFormat = options.manifest.verificationEnvelope?.proofFormat;
  const requestsProofCarrying =
    trustTier === PROOF_CARRYING_WASI_TRUST_TIER ||
    options.manifest.verificationEnvelope?.requestedTrustTier === PROOF_CARRYING_WASI_TRUST_TIER ||
    envProofFormat === "verus-quint-pcc-v1" ||
    envProofFormat === "dafny-quint-pcc-v1";

  if (requestsProofCarrying) {
    if (wasiTarget !== "wasi-0.3") {
      return blockedOutcome(
        `Refused "${options.manifest.id}": verified-proof-carrying tier strictly requires WASI 0.3 (got "${wasiTarget}").`,
        netEvents,
      );
    }
    const pccCheck = await verifyProofCarryingWasiPlugin({
      manifest: options.manifest,
      ...(options.manifestBytes ? { manifestBytes: options.manifestBytes } : {}),
      pluginSignature: options.pluginSignature,
      wasmBytes: options.entryBytes,
      ...(options.pluginTrustedPublicKeysPem
        ? { trustedPluginPublicKeysPem: options.pluginTrustedPublicKeysPem }
        : {}),
      proofBundle: options.proofCarryingBundle,
      trustedProofAuthorityPublicKeysPem: options.proofAuthorityPublicKeysPem ?? [],
      ...(options.revokedProofCertIds ? { revokedProofCertIds: options.revokedProofCertIds } : {}),
      ...(options.revokedProofAuthorityFingerprints
        ? { revokedProofAuthorityFingerprints: options.revokedProofAuthorityFingerprints }
        : {}),
      ...(options.proofArtifactBytes ? { proofArtifactBytes: options.proofArtifactBytes } : {}),
      ...(options.quintSpecBytes ? { quintSpecBytes: options.quintSpecBytes } : {}),
      ...(options.quintTraceBytes ? { quintTraceBytes: options.quintTraceBytes } : {}),
      evalContext: options.policyContext,
    });
    if (!pccCheck.ok) {
      return blockedOutcome(`[${pccCheck.code}] ${pccCheck.reason}`, netEvents);
    }
  }

  const probe = options.probeWasmtime
    ? await options.probeWasmtime()
    : await probeWasmtime({
        platform: options.platform,
        ...(options.wasmtimeBin ? { explicitBinaryPath: options.wasmtimeBin } : {}),
        ...(options.bundledAppDir ? { bundledAppDir: options.bundledAppDir } : {}),
        ...(options.expectedWasmtimeSha256
          ? { expectedSha256: options.expectedWasmtimeSha256 }
          : {}),
        ...(options.wasmtimeChecksumManifest
          ? { checksumManifest: options.wasmtimeChecksumManifest }
          : {}),
      });
  const targetReady =
    wasiTarget === "wasi-0.3"
      ? probe.available && probe.wasi03Supported
      : probe.available && (probe.wasi02Supported ?? probe.wasi03Supported);
  if (!targetReady || !probe.binaryPath) {
    return blockedOutcome(
      probe.reason ??
        `Wasmtime ${wasiTarget === "wasi-0.3" ? MIN_WASMTIME_WASI03_MAJOR : MIN_WASMTIME_WASI02_MAJOR}+ (${wasiTarget}) is unavailable; refusing unsandboxed WebAssembly execution.`,
      netEvents,
    );
  }

  const isDevUnsigned = trustTier === "dev-unsigned";
  // Defense-in-depth runtime hard-lock for unsigned local dev `.wasm` quarantine:
  // unconditionally disable write_workspace, host_http, host_ws, network, allowed destinations, and secrets/settings.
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
  const allowWriteWs = !isDevUnsigned && perms.has("write_workspace");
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

  let staged: PreparedWasmStaging | null = null;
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
    try {
      staged = await stageWasmInTransientScratch({
        entryBytes: options.entryBytes,
        transientDirs: options.transientDirs,
        transientScratchDir: options.transientScratchDir,
        policyContext: options.policyContext,
        encryptedStore: options.encryptedStore,
        workspaceDir: options.workspaceDir,
      });
    } catch (err) {
      return blockedOutcome(
        err instanceof Error ? err.message : String(err),
        netEvents,
      );
    }

    const wasmFilePath = staged.wasmFilePath;
    // ZERO raw `--dir` preopens for BOTH read_workspace AND write_workspace!
    // Every workspace & extra root mount is strictly mediated through WasmPluginVfs.
    const preopens: WasmPreopenMount[] = [];
    const vfsMounts: WasmVfsMount[] = [];
    const guestMounts: Array<{ guestPath: string; readOnly: boolean; kind: string; transport: "vfs" }> = [];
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
          writable: allowWriteWs,
        });
        guestMounts.push({
          guestPath: workspaceGuestPath,
          readOnly: !allowWriteWs,
          kind: "workspace",
          transport: "vfs",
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
          writable: spec.writable,
        });
        guestMounts.push({
          guestPath,
          readOnly: !spec.writable,
          kind: spec.kind,
          transport: "vfs",
        });
      }
    }

    const vfs = new WasmPluginVfs({
      enabled: allowReadWs,
      allowWrite: allowWriteWs,
      trustTier,
      mounts: vfsMounts,
      policyContext: options.policyContext,
      exclusionPolicy: options.exclusionPolicy,
      platform: options.platform,
      ...(options.vfsMaxWriteBytesPerRun !== undefined
        ? { maxWriteBytesPerRun: options.vfsMaxWriteBytesPerRun }
        : {}),
      ...(options.vfsMaxWriteFileBytes !== undefined
        ? { maxWriteFileBytes: options.vfsMaxWriteFileBytes }
        : {}),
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
      ...(typeof probe.majorVersion === "number"
        ? { wasmtimeMajorVersion: probe.majorVersion }
        : {}),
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
          vfsWrite: allowWriteWs,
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
    const pinnedPreSpawnSha =
      options.expectedWasmtimeSha256 ??
      resolveChecksumManifestDigest(
        options.wasmtimeChecksumManifest,
        probe.version,
        process.platform,
        process.arch,
      ) ??
      getRecordedWasmtimeBinaryDigest(wasmtimeBinaryPath);
    if (pinnedPreSpawnSha !== null) {
      const preSpawnIntegrity = await verifyWasmtimeBinaryPreSpawn(wasmtimeBinaryPath, {
        expectedSha256: pinnedPreSpawnSha,
        platform: process.platform,
      });
      if (!preSpawnIntegrity.ok) {
        return blockedOutcome(
          preSpawnIntegrity.reason ?? "Wasmtime binary failed pre-spawn SHA-256 verification.",
          netEvents,
        );
      }
    } else {
      if (
        !wasmtimeBinaryPath ||
        !isAbsolute(wasmtimeBinaryPath) ||
        wasmtimeBinaryPath.includes("\0") ||
        isUncOrNetworkPath(wasmtimeBinaryPath)
      ) {
        return blockedOutcome(
          `Refused unsafe or non-absolute Wasmtime binary path "${withoutSecrets(String(wasmtimeBinaryPath))}".`,
          netEvents,
        );
      }
      const binStat = await stat(wasmtimeBinaryPath).catch(() => null);
      if (!binStat || !binStat.isFile()) {
        return blockedOutcome(
          `Wasmtime binary at "${withoutSecrets(wasmtimeBinaryPath)}" is unavailable before spawn.`,
          netEvents,
        );
      }
    }

    const activeScratchDir = staged.runDir;
    const processRegistry = options.activeProcessRegistry ?? defaultWasmActiveProcessRegistry;
    const runId = `wasm-run-${randomBytes(8).toString("hex")}`;
    const hostcallSemaphore = new HostcallConcurrencySemaphore(
      MAX_IN_FLIGHT_HOSTCALLS,
      MAX_QUEUED_HOSTCALLS,
    );

    // Optional Phase 5 `P5-5` lean Rust `astra-wasm-host` sidecar discovery + verification.
    // Explicit `astraWasmHostBin` / `ASTRA_NAVI_WASM_HOST_BIN` fails closed if missing/tampered;
    // otherwise prefers the sidecar when available and falls back seamlessly to direct `wasmtime` CLI.
    let validatedAotCacheDir: string | undefined;
    if (options.aotCacheDir?.trim()) {
      const checkedCache = await validateTransientAotCacheDir({
        rawDir: options.aotCacheDir,
        policyContext: options.policyContext,
        encryptedStore: options.encryptedStore,
      });
      if (!checkedCache.ok) {
        return blockedOutcome(checkedCache.reason, netEvents);
      }
      validatedAotCacheDir = checkedCache.dir;
    }

    const explicitSidecarConfigured = Boolean(
      options.astraWasmHostBin?.trim() || process.env["ASTRA_NAVI_WASM_HOST_BIN"]?.trim(),
    );
    let activeSidecar: { binaryPath: string; version: string | null } | null = null;
    if (options.preferSidecar !== false) {
      const sidecarProbe = options.probeAstraWasmHost
        ? await options.probeAstraWasmHost()
        : await locateAstraWasmHost({
            platform: options.platform,
            ...(options.astraWasmHostBin ? { explicitPath: options.astraWasmHostBin } : {}),
            ...(options.bundledAppDir ? { bundledAppDir: options.bundledAppDir } : {}),
            ...(options.expectedAstraWasmHostSha256
              ? { expectedSha256: options.expectedAstraWasmHostSha256 }
              : {}),
            ...(options.astraWasmHostChecksumManifest
              ? { checksumManifest: options.astraWasmHostChecksumManifest }
              : {}),
            requireTarget: wasiTarget,
          });

      if (sidecarProbe.ok && sidecarProbe.binaryPath) {
        const pinnedSidecarSha =
          options.expectedAstraWasmHostSha256 ??
          resolveChecksumManifestDigest(
            options.astraWasmHostChecksumManifest,
            sidecarProbe.version,
            process.platform,
            process.arch,
          ) ??
          getRecordedAstraWasmHostBinaryDigest(sidecarProbe.binaryPath);
        const sidecarIntegrity = await verifyAstraWasmHostBinaryPreSpawn(sidecarProbe.binaryPath, {
          ...(pinnedSidecarSha ? { expectedSha256: pinnedSidecarSha } : {}),
          platform: process.platform,
        });
        if (!sidecarIntegrity.ok) {
          if (explicitSidecarConfigured || pinnedSidecarSha !== null) {
            return blockedOutcome(
              sidecarIntegrity.reason ??
                "astra-wasm-host sidecar failed pre-spawn SHA-256 verification.",
              netEvents,
            );
          }
        } else {
          activeSidecar = {
            binaryPath: sidecarProbe.binaryPath,
            version: sidecarProbe.version,
          };
        }
      } else if (explicitSidecarConfigured) {
        return blockedOutcome(
          sidecarProbe.reason ?? "Configured astra-wasm-host sidecar binary is unavailable.",
          netEvents,
        );
      }
    }

    const dispatchGuestHostFrame = (
      parsed: Record<string, unknown>,
      writeHostResponse: (resp: unknown) => void,
      trackPromise: (p: Promise<void>) => void,
      isCancelled: () => boolean,
    ): boolean => {
      const dispatchWork = (
        work: () => Promise<unknown>,
        fallbackResultKind: string,
        fallbackId: string,
      ): void => {
        const p = hostcallSemaphore
          .run(async () => {
            if (isCancelled() || options.signal?.aborted) {
              return null;
            }
            return work();
          })
          .then((resp) => {
            if (resp !== null) writeHostResponse(resp);
          })
          .catch((err) => {
            writeHostResponse({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: fallbackResultKind,
              id: fallbackId,
              ok: false,
              blocked: true,
              error: withoutSecrets(err instanceof Error ? err.message : String(err)),
            });
          });
        trackPromise(p);
      };

      const kind = parsed["kind"];
      if (kind === "host_http") {
        const reqFrame = parsed as unknown as HostHttpFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "req";
        if (isDevUnsigned) {
          netEvents.push({
            host: "denied",
            port: 0,
            allowed: false,
            reason: "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
          });
          dispatchWork(
            async () => ({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: "host_http_result",
              id,
              ok: false,
              blocked: true,
              error:
                "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
            }),
            "host_http_result",
            id,
          );
          return true;
        }
        dispatchWork(
          () => executeMediatedWasmHttp(reqFrame, httpPolicy, httpState, options.signal),
          "host_http_result",
          id,
        );
        return true;
      }
      if (
        kind === "host_vfs_read" ||
        kind === "host_vfs_list" ||
        kind === "host_vfs_stat" ||
        kind === "host_vfs_write" ||
        kind === "host_vfs_mkdir" ||
        kind === "host_vfs_rename"
      ) {
        const reqFrame = parsed as unknown as HostVfsFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "vfs";
        if (
          isDevUnsigned &&
          (kind === "host_vfs_write" || kind === "host_vfs_mkdir" || kind === "host_vfs_rename")
        ) {
          dispatchWork(
            async () => ({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: "host_vfs_result",
              id,
              ok: false,
              blocked: true,
              error:
                "Dev-unsigned WASM quarantine hard-locks workspace writes; only read-only VFS is permitted.",
            }),
            "host_vfs_result",
            id,
          );
          return true;
        }
        dispatchWork(() => vfs.dispatch(reqFrame), "host_vfs_result", id);
        return true;
      }
      if (kind === "host_embed") {
        const reqFrame = parsed as unknown as HostEmbedFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "embed";
        dispatchWork(
          () => executeMediatedWasmEmbed(reqFrame, embedPolicy, embedState),
          "host_embed_result",
          id,
        );
        return true;
      }
      if (
        kind === "host_kv_get" ||
        kind === "host_kv_set" ||
        kind === "host_kv_delete" ||
        kind === "host_kv_list"
      ) {
        const reqFrame = parsed as unknown as HostKvFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "kv";
        dispatchWork(() => kvStore.dispatch(reqFrame), "host_kv_result", id);
        return true;
      }
      if (
        kind === "host_ws_open" ||
        kind === "host_ws_send" ||
        kind === "host_ws_recv" ||
        kind === "host_ws_close" ||
        kind === "host_ws_exchange"
      ) {
        const reqFrame = parsed as unknown as HostWsFrameRequest;
        const id =
          typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "ws";
        if (isDevUnsigned) {
          netEvents.push({
            host: "denied",
            port: 0,
            allowed: false,
            reason: "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
          });
          dispatchWork(
            async () => ({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: "host_ws_result",
              id,
              ok: false,
              blocked: true,
              error:
                "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
            }),
            "host_ws_result",
            id,
          );
          return true;
        }
        dispatchWork(() => wsManager.dispatch(reqFrame), "host_ws_result", id);
        return true;
      }
      return false;
    };

    const spawnOutcome: WasmSpawnOutcome = activeSidecar
      ? await executeViaAstraWasmHostSidecar({
          sidecarBinaryPath: activeSidecar.binaryPath,
          wasmtimeBinaryPath,
          wasmFilePath,
          activeScratchDir,
          ...(validatedAotCacheDir ? { aotCacheDir: validatedAotCacheDir } : {}),
          platform: options.platform,
          runId,
          pluginId: options.manifest.id,
          trustTier,
          ...(options.publisherKeyId ? { publisherKeyId: options.publisherKeyId } : {}),
          ...(options.publisherFingerprintSha256
            ? { publisherFingerprintSha256: options.publisherFingerprintSha256 }
            : {}),
          wasiTarget,
          fuel,
          memoryBytes: effectiveMemoryBytes,
          timeoutMs,
          maxStdoutBytes,
          maxStderrBytes,
          invokePayload,
          processRegistry,
          hostcallSemaphore,
          wsManager,
          ...(options.signal ? { signal: options.signal } : {}),
          dispatchHostFrame: (frame, reply, track) =>
            dispatchGuestHostFrame(frame, reply, track, () => false),
        })
      : await new Promise<WasmSpawnOutcome>((resolveSpawn) => {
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
      let protocolViolation: string | null = null;
      let revokedReason: string | null = null;
      let finalFrame: { ok?: boolean; result?: unknown; error?: string } | null = null;
      let settled = false;
      let exited = false;
      const exitWaiters = new Set<() => void>();
      const inFlightHostCalls = new Set<Promise<void>>();

      const notifyExited = (): void => {
        if (exited) return;
        exited = true;
        for (const w of exitWaiters) w();
        exitWaiters.clear();
      };

      const terminateFast = (sig: NodeJS.Signals): void => {
        wsManager.closeAll();
        try {
          if (!child.stdin.destroyed) child.stdin.destroy();
        } catch {
          // ignore
        }
        try {
          child.kill(sig);
        } catch {
          try {
            child.kill();
          } catch {
            // already gone
          }
        }
      };

      const abortForRevocation = (reason: string): Promise<void> => {
        if (!revokedReason) revokedReason = reason;
        if (exited || settled || child.exitCode !== null || child.signalCode !== null) {
          notifyExited();
          return Promise.resolve();
        }
        return new Promise<void>((resolveAbort) => {
          let done = false;
          let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
          let failsafeTimer: ReturnType<typeof setTimeout> | null = null;
          const finishAbort = (): void => {
            if (done) return;
            done = true;
            if (fallbackTimer) clearTimeout(fallbackTimer);
            if (failsafeTimer) clearTimeout(failsafeTimer);
            exitWaiters.delete(finishAbort);
            resolveAbort();
          };
          exitWaiters.add(finishAbort);
          terminateFast("SIGTERM");
          fallbackTimer = setTimeout(() => {
            if (!exited && child.exitCode === null && child.signalCode === null) {
              terminateFast("SIGKILL");
            }
          }, REVOCATION_SIGKILL_FALLBACK_MS);
          failsafeTimer = setTimeout(() => {
            if (!exited && child.exitCode === null && child.signalCode === null) {
              terminateFast("SIGKILL");
            }
            finishAbort();
          }, REVOCATION_ABORT_FAILSAFE_MS);
        });
      };

      const unregisterProcess = processRegistry.register({
        runId,
        pluginId: options.manifest.id,
        trustTier,
        ...(options.publisherKeyId ? { publisherKeyId: options.publisherKeyId } : {}),
        ...(options.publisherFingerprintSha256
          ? { publisherFingerprintSha256: options.publisherFingerprintSha256 }
          : {}),
        ...(typeof child.pid === "number" ? { pid: child.pid } : {}),
        startedAtMs: Date.now(),
        abort: abortForRevocation,
      });

      const finish = (
        exitCode: number | null,
        sig: NodeJS.Signals | null,
        spawnError?: string,
      ): void => {
        if (settled) return;
        settled = true;
        notifyExited();
        unregisterProcess();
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
          protocolViolation,
          revokedReason,
          peakInFlightHostcalls: hostcallSemaphore.peakInFlight,
          finalFrame,
          ...(spawnError ? { spawnError } : {}),
        });
      };

      const killChild = (): void => {
        terminateFast("SIGKILL");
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

      const writeHostResponse = (resp: unknown): void => {
        if (
          resp &&
          typeof resp === "object" &&
          (resp as { blocked?: unknown }).blocked === true
        ) {
          hostCallBlocked = true;
        }
        if (!settled && !exited && !child.stdin.destroyed && !child.stdin.writableEnded) {
          child.stdin.write(`${JSON.stringify(resp)}\n`);
        }
      };

      const dispatchHostCall = (
        work: () => Promise<unknown>,
        fallbackResultKind: string,
        fallbackId: string,
      ): void => {
        const p = hostcallSemaphore
          .run(async () => {
            if (settled || exited || revokedReason !== null || options.signal?.aborted) {
              return null;
            }
            return work();
          })
          .then((resp) => {
            if (resp !== null) writeHostResponse(resp);
          })
          .catch((err) => {
            writeHostResponse({
              protocol: ASTRA_WASM_PROTOCOL_VERSION,
              kind: fallbackResultKind,
              id: fallbackId,
              ok: false,
              blocked: true,
              error: withoutSecrets(err instanceof Error ? err.message : String(err)),
            });
          });
        inFlightHostCalls.add(p);
        void p.finally(() => inFlightHostCalls.delete(p));
      };

      const handleStdoutLine = (rawLine: string): void => {
        if (protocolViolation || revokedReason) return;
        const parsedFrame = parseBoundedNdjsonFrame(rawLine, {
          maxDepth: MAX_NDJSON_DEPTH,
          maxLineBytes: MAX_NDJSON_LINE_BYTES,
        });
        if (!parsedFrame.ok) {
          if (
            parsedFrame.reason === "depth_exceeded" ||
            parsedFrame.reason === "line_too_large"
          ) {
            protocolViolation =
              parsedFrame.error ?? "Plugin NDJSON frame violated host framing limits.";
            hostCallBlocked = true;
            killChild();
          }
          return;
        }
        const parsed = parsedFrame.value;
        const kind = parsed["kind"];
        if (kind === "host_http") {
          const reqFrame = parsed as unknown as HostHttpFrameRequest;
          const id =
            typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "req";
          if (isDevUnsigned) {
            netEvents.push({
              host: "denied",
              port: 0,
              allowed: false,
              reason: "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
            });
            dispatchHostCall(
              async () => ({
                protocol: ASTRA_WASM_PROTOCOL_VERSION,
                kind: "host_http_result",
                id,
                ok: false,
                blocked: true,
                error:
                  "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
              }),
              "host_http_result",
              id,
            );
            return;
          }
          dispatchHostCall(
            () => executeMediatedWasmHttp(reqFrame, httpPolicy, httpState, options.signal),
            "host_http_result",
            id,
          );
          return;
        }
        if (
          kind === "host_vfs_read" ||
          kind === "host_vfs_list" ||
          kind === "host_vfs_stat" ||
          kind === "host_vfs_write" ||
          kind === "host_vfs_mkdir" ||
          kind === "host_vfs_rename"
        ) {
          const reqFrame = parsed as unknown as HostVfsFrameRequest;
          const id =
            typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "vfs";
          if (
            isDevUnsigned &&
            (kind === "host_vfs_write" || kind === "host_vfs_mkdir" || kind === "host_vfs_rename")
          ) {
            dispatchHostCall(
              async () => ({
                protocol: ASTRA_WASM_PROTOCOL_VERSION,
                kind: "host_vfs_result",
                id,
                ok: false,
                blocked: true,
                error:
                  "Dev-unsigned WASM quarantine hard-locks workspace writes; only read-only VFS is permitted.",
              }),
              "host_vfs_result",
              id,
            );
            return;
          }
          dispatchHostCall(() => vfs.dispatch(reqFrame), "host_vfs_result", id);
          return;
        }
        if (kind === "host_embed") {
          const reqFrame = parsed as unknown as HostEmbedFrameRequest;
          const id =
            typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "embed";
          dispatchHostCall(
            () => executeMediatedWasmEmbed(reqFrame, embedPolicy, embedState),
            "host_embed_result",
            id,
          );
          return;
        }
        if (
          kind === "host_kv_get" ||
          kind === "host_kv_set" ||
          kind === "host_kv_delete" ||
          kind === "host_kv_list"
        ) {
          const reqFrame = parsed as unknown as HostKvFrameRequest;
          const id =
            typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "kv";
          dispatchHostCall(() => kvStore.dispatch(reqFrame), "host_kv_result", id);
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
          const id =
            typeof reqFrame.id === "string" && reqFrame.id.length <= 64 ? reqFrame.id : "ws";
          if (isDevUnsigned) {
            netEvents.push({
              host: "denied",
              port: 0,
              allowed: false,
              reason: "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
            });
            dispatchHostCall(
              async () => ({
                protocol: ASTRA_WASM_PROTOCOL_VERSION,
                kind: "host_ws_result",
                id,
                ok: false,
                blocked: true,
                error:
                  "Dev-unsigned WASM quarantine hard-locks network (host_http/host_ws) and secrets.",
              }),
              "host_ws_result",
              id,
            );
            return;
          }
          dispatchHostCall(() => wsManager.dispatch(reqFrame), "host_ws_result", id);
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
          if (protocolViolation || revokedReason) return;
          nl = lineBuffer.indexOf("\n");
        }
        if (Buffer.byteLength(lineBuffer, "utf8") > MAX_NDJSON_LINE_BYTES) {
          protocolViolation = `Plugin NDJSON frame exceeded maximum line size (${MAX_NDJSON_LINE_BYTES} bytes).`;
          hostCallBlocked = true;
          killChild();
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
      child.on("exit", () => notifyExited());
      child.on("error", (err) => finish(null, null, err.message));
      child.on("close", (code, sig) => {
        notifyExited();
        if (!protocolViolation && !revokedReason && lineBuffer.trim()) {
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

    const hostSidecar: WasmHostSidecarInfo = activeSidecar
      ? {
          used: true,
          binaryPath: activeSidecar.binaryPath,
          version: activeSidecar.version,
          ...(spawnOutcome.aotCacheHit !== undefined
            ? { aotCacheHit: spawnOutcome.aotCacheHit }
            : {}),
          ...(spawnOutcome.aotCacheKey !== undefined
            ? { aotCacheKey: spawnOutcome.aotCacheKey }
            : {}),
          protocol: "AWHF/1+ndjson",
        }
      : { used: false, binaryPath: null, version: null };

    const stdout = withoutSecrets(spawnOutcome.stdout);
    const stderr = withoutSecrets(spawnOutcome.stderr);

    if (spawnOutcome.spawnError) {
      return blockedOutcome(
        `Failed to launch Wasmtime sandbox: ${spawnOutcome.spawnError}`,
        netEvents,
      );
    }

    if (spawnOutcome.revokedReason) {
      const reason = withoutSecrets(spawnOutcome.revokedReason);
      return {
        ok: false,
        blocked: true,
        timedOut: false,
        cancelled: true,
        isolated: true,
        sandboxBackend: "wasmtime",
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
    }

    if (spawnOutcome.protocolViolation) {
      const reason = withoutSecrets(spawnOutcome.protocolViolation);
      return {
        ok: false,
        blocked: true,
        timedOut: false,
        isolated: true,
        sandboxBackend: "wasmtime",
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
        stdout,
        stderr,
        reason,
        error: reason,
        netEvents,
      };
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
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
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
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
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
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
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
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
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
          hostSidecar,
          trustTier,
          wasiTarget,
          effectiveMemoryBytes,
          peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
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
        hostSidecar,
        trustTier,
        wasiTarget,
        effectiveMemoryBytes,
        peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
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
      hostSidecar,
      trustTier,
      wasiTarget,
      effectiveMemoryBytes,
      peakInFlightHostcalls: spawnOutcome.peakInFlightHostcalls,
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
    if (staged) {
      await rm(staged.runDir, { recursive: true, force: true }).catch(() => undefined);
      if (staged.privateRuntimeDir) {
        await tidyPrivateRuntimeDir(staged.privateRuntimeDir).catch(() => undefined);
      }
    }
  }
}

export interface WasmPluginHostOptions {
  wasmtimeBin?: string;
  astraWasmHostBin?: string;
  expectedAstraWasmHostSha256?: string;
  astraWasmHostChecksumManifest?: Readonly<Record<string, string>>;
  probeAstraWasmHost?: () => Promise<AstraWasmHostLocatorResult>;
  preferSidecar?: boolean;
  aotCacheDir?: string;
  bundledAppDir?: string;
  expectedWasmtimeSha256?: string;
  wasmtimeChecksumManifest?: Readonly<Record<string, string>>;
  probeWasmtime?: () => Promise<WasmtimeProbeStatus>;
  resourceGovernor?: ResourceGovernor | null | (() => ResourceGovernor | null | undefined);
  wasmMaxMemoryBytes?: number | (() => number | undefined);
  embedder?: WasmHostEmbedder | null | (() => WasmHostEmbedder | null | undefined);
  encryptedStore?: EncryptedStore | null | (() => EncryptedStore | null | undefined);
  transientDirs?: Pick<TransientDirs, "scratch"> | null | (() => Pick<TransientDirs, "scratch"> | null | undefined);
  transientScratchDir?: string | (() => string | undefined);
  activeProcessRegistry?: WasmActiveProcessRegistry;
}

/**
 * Stateful WebAssembly plugin host wrapper binding host services (`ResourceGovernor`,
 * `LocalEmbedder`, `EncryptedStore`, `TransientDirs`, `WasmActiveProcessRegistry`, `wasmtimeBin`)
 * to `executeWasmPlugin()`.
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

  private resolveTransientDirs(): Pick<TransientDirs, "scratch"> | null {
    const src = this.options.transientDirs;
    return (typeof src === "function" ? src() : src) ?? null;
  }

  private resolveTransientScratchDir(): string | undefined {
    const src = this.options.transientScratchDir;
    return typeof src === "function" ? src() : src;
  }

  async execute(options: WasmPluginExecuteOptions): Promise<WasmPluginExecutionOutcome> {
    const maxBytes = options.wasmMaxMemoryBytes ?? this.resolveMaxMemoryBytes();
    const governor = options.resourceGovernor ?? this.resolveGovernor();
    const embedder = options.embedder ?? this.resolveEmbedder();
    const encryptedStore = options.encryptedStore ?? this.resolveEncryptedStore();
    const transientDirs = options.transientDirs ?? this.resolveTransientDirs();
    const transientScratchDir = options.transientScratchDir ?? this.resolveTransientScratchDir();
    return executeWasmPlugin({
      ...options,
      ...(this.options.wasmtimeBin && !options.wasmtimeBin
        ? { wasmtimeBin: this.options.wasmtimeBin }
        : {}),
      ...(this.options.astraWasmHostBin && !options.astraWasmHostBin
        ? { astraWasmHostBin: this.options.astraWasmHostBin }
        : {}),
      ...(this.options.expectedAstraWasmHostSha256 && !options.expectedAstraWasmHostSha256
        ? { expectedAstraWasmHostSha256: this.options.expectedAstraWasmHostSha256 }
        : {}),
      ...(this.options.astraWasmHostChecksumManifest && !options.astraWasmHostChecksumManifest
        ? { astraWasmHostChecksumManifest: this.options.astraWasmHostChecksumManifest }
        : {}),
      ...(this.options.probeAstraWasmHost && !options.probeAstraWasmHost
        ? { probeAstraWasmHost: this.options.probeAstraWasmHost }
        : {}),
      ...(this.options.preferSidecar !== undefined && options.preferSidecar === undefined
        ? { preferSidecar: this.options.preferSidecar }
        : {}),
      ...(this.options.aotCacheDir && !options.aotCacheDir
        ? { aotCacheDir: this.options.aotCacheDir }
        : {}),
      ...(this.options.bundledAppDir && !options.bundledAppDir
        ? { bundledAppDir: this.options.bundledAppDir }
        : {}),
      ...(this.options.expectedWasmtimeSha256 && !options.expectedWasmtimeSha256
        ? { expectedWasmtimeSha256: this.options.expectedWasmtimeSha256 }
        : {}),
      ...(this.options.wasmtimeChecksumManifest && !options.wasmtimeChecksumManifest
        ? { wasmtimeChecksumManifest: this.options.wasmtimeChecksumManifest }
        : {}),
      ...(this.options.probeWasmtime && !options.probeWasmtime
        ? { probeWasmtime: this.options.probeWasmtime }
        : {}),
      ...(this.options.activeProcessRegistry && !options.activeProcessRegistry
        ? { activeProcessRegistry: this.options.activeProcessRegistry }
        : {}),
      ...(maxBytes !== undefined ? { wasmMaxMemoryBytes: maxBytes } : {}),
      ...(governor ? { resourceGovernor: governor } : {}),
      ...(embedder ? { embedder } : {}),
      ...(encryptedStore ? { encryptedStore } : {}),
      ...(transientDirs ? { transientDirs } : {}),
      ...(transientScratchDir ? { transientScratchDir } : {}),
    });
  }

  /**
   * Probes Wasmtime `>= 46` (`MIN_WASMTIME_WASI03_MAJOR`) readiness for native WASI 0.3
   * chained untrusted connector streams.
   */
  async probeWasi03StreamCapability(): Promise<Wasi03RuntimeCapability> {
    const probe = this.options.probeWasmtime
      ? await this.options.probeWasmtime()
      : await probeWasmtime({
          ...(this.options.wasmtimeBin ? { explicitBinaryPath: this.options.wasmtimeBin } : {}),
          ...(this.options.bundledAppDir ? { bundledAppDir: this.options.bundledAppDir } : {}),
          ...(this.options.expectedWasmtimeSha256
            ? { expectedSha256: this.options.expectedWasmtimeSha256 }
            : {}),
          ...(this.options.wasmtimeChecksumManifest
            ? { checksumManifest: this.options.wasmtimeChecksumManifest }
            : {}),
        });
    return evaluateWasi03RuntimeCapability(probe);
  }

  /**
   * Builds a bounded WASI 0.3 chained untrusted connector stream pipeline backed by this
   * host's Wasmtime 46+ probe and `ASTRA_WASM_STREAM_MAX_QUEUE` backpressure cap.
   */
  async createWasi03ConnectorPipeline(
    options: Omit<Wasi03PipelineOptions, "wasmtimeProbe"> & {
      wasmtimeProbe?: WasmtimeProbeStatus | null;
    },
  ): Promise<Wasi03ConnectorPipeline> {
    const probe =
      options.wasmtimeProbe !== undefined
        ? options.wasmtimeProbe
        : this.options.probeWasmtime
          ? await this.options.probeWasmtime()
          : await probeWasmtime({
              ...(this.options.wasmtimeBin ? { explicitBinaryPath: this.options.wasmtimeBin } : {}),
              ...(this.options.bundledAppDir ? { bundledAppDir: this.options.bundledAppDir } : {}),
            });
    const boundedHwm = Math.min(
      ASTRA_WASM_STREAM_MAX_QUEUE,
      Math.max(1, Math.trunc(options.highWaterMark ?? 16)),
    );
    return createWasi03ConnectorPipeline({
      ...options,
      wasmtimeProbe: probe,
      highWaterMark: boundedHwm,
    });
  }
}

import {
  buildScrubbedProbeEnv,
  locateWasmtime,
  parseWasmtimeVersionOutput,
  recordWasmtimeBinaryDigest,
  resetWasmtimePreSpawnCacheForTest,
  resolveWasmtimeCandidate,
} from "../wasmtimeLocator.ts";
import {
  createUnavailableWasmtimeProbeStatus,
  DEFAULT_WASM_WASI_TARGET,
  MIN_WASMTIME_WASI02_MAJOR,
  MIN_WASMTIME_WASI03_MAJOR,
  type WasmtimeProbeStatus,
  type WasmWasiTarget,
} from "../../shared/wasmPluginSandbox.ts";
import {
  MAX_WASM_FUEL,
  MAX_WASM_MEMORY_MB,
  MAX_WASM_TIMEOUT_MS,
  MIN_WASM_FUEL,
  MIN_WASM_MEMORY_BYTES,
} from "./constants.ts";
import type {
  BuildWasmtimeRunArgsOptions,
  ParsedWasmtimeVersion,
  ProbeWasmtimeOptions,
  ResolveWasmtimeOptions,
} from "./types.ts";

/** Parses `wasmtime 51.0.1 (af889753a 2026-12-04)` or `wasmtime-cli 46.0.0`. */
export function parseWasmtimeVersionImpl(output: string): ParsedWasmtimeVersion | null {
  const parsed = parseWasmtimeVersionOutput(output);
  if (!parsed) return null;
  return {
    version: `${parsed.major}.${parsed.minor}.${parsed.patch}`,
    major: parsed.major,
    minor: parsed.minor,
    patch: parsed.patch,
  };
}

/**
 * Resolves a local `wasmtime` / `wasmtime.exe` binary via `wasmtimeLocator.ts`.
 * Search order: explicit -> bundled app resources -> `~/.wasmtime/bin` -> `PATH` / standard OS dirs.
 * Rejects UNC/network paths, relative paths, and control characters; fails closed on invalid explicit paths.
 */
export function resolveWasmtimeBinaryImpl(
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

export async function probeWasmtimeImpl(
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

export function buildWasmtimeRunArgsImpl(options: BuildWasmtimeRunArgsOptions): string[] {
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

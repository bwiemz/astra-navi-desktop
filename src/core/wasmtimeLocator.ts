import { execFile, type ExecException } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { constants as fsConstants, statSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute as isAbsoluteOnThisMachine, posix, win32 } from "node:path";
import { openNoFollow } from "./noFollowOpen.ts";
import { isNetworkPath } from "./pathIdentity.ts";
import { withoutSecrets } from "./secrets.ts";
import type { WasmWasiTarget } from "../shared/wasmPluginSandbox.ts";

/**
 * Cross-platform (`linux`, `win32`, `darwin`) `wasmtime` binary locator, version/capability
 * classifier, SHA-256 verifier, and per-OS install/upgrade guide (`T-3b`).
 *
 * Security & honesty invariants:
 * 1. Exact deterministic search order:
 *    explicit configured path -> bundled app binary -> `~/.wasmtime/bin/wasmtime(.exe)` -> `PATH`.
 *    When an explicit path (`explicitPath` or `ASTRA_NAVI_WASMTIME_BIN`) is configured, fails
 *    closed if invalid/missing instead of silently falling back.
 * 2. Zero shell interpolation: executes `wasmtime --version` strictly via `execFile` with a
 *    scrubbed minimal environment, bounded timeout, and `windowsHide: true`.
 * 3. Rejects relative paths, NUL/control bytes, and network/UNC paths (`\\server\share`, `//host`).
 * 4. Constant-time SHA-256 verification (`timingSafeEqual`) against caller-supplied digests or
 *    pinned checksum manifests.
 * 5. Zero hidden background downloads: emits truthful, copy-pasteable per-OS install/upgrade
 *    instructions (`autoDownloadSupported: false`).
 * 6. Strictly read-only (zero filesystem writes).
 */

/** Minimum Wasmtime major version supporting stable WASI 0.2 (`wasm32-wasip2`). */
export const WASMTIME_WASI02_MIN_MAJOR = 24 as const;
/** Minimum Wasmtime major version supporting WASI 0.3 (`-S p3=y`). */
export const WASMTIME_WASI03_MIN_MAJOR = 42 as const;
/** Recommended Wasmtime major version with WASI 0.3 enabled by default (Astra sandbox baseline). */
export const WASMTIME_WASI03_RECOMMENDED_MAJOR = 46 as const;

export const WASMTIME_OFFICIAL_INSTALL_URL = "https://wasmtime.dev/" as const;
export const WASMTIME_RELEASES_URL = "https://github.com/bytecodealliance/wasmtime/releases" as const;

const WASMTIME_VERSION_TIMEOUT_MS = 5_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export type WasmtimeBinarySource = "explicit" | "bundled" | "user-home" | "path";

export type WasmtimeCapabilityTier = "wasi-0.3" | "wasi-0.2" | "unsupported" | "unavailable";

export interface ParsedWasmtimeSemver {
  version: string;
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
  commit: string | null;
  raw: string;
}

export interface WasmtimeCapabilityClassification {
  wasi02Supported: boolean;
  wasi03Supported: boolean;
  /** True when Wasmtime >= 46 (WASI 0.3 enabled by default in Astra's sandbox). */
  wasi03DefaultEnabled: boolean;
  supportedTargets: WasmWasiTarget[];
  tier: Exclude<WasmtimeCapabilityTier, "unavailable">;
}

export interface WasmtimeChecksumVerification {
  ok: boolean;
  expectedSha256: string;
  actualSha256: string | null;
  reason: string | null;
}

export interface WasmtimeInstallGuidance {
  platform: NodeJS.Platform;
  action: "install" | "upgrade";
  summary: string;
  commands: string[];
  manualUrl: string;
  releasesUrl: string;
  expectedBinaryPath: string;
  envOverrideHint: string;
  /** Astra never performs hidden background runtime downloads. */
  autoDownloadSupported: false;
}

export interface WasmtimeLocatorResult {
  ok: boolean;
  found: boolean;
  binaryPath: string | null;
  source: WasmtimeBinarySource | null;
  platform: NodeJS.Platform;
  arch: string;
  version: string | null;
  parsedVersion: ParsedWasmtimeSemver | null;
  wasi02Supported: boolean;
  wasi03Supported: boolean;
  wasi03DefaultEnabled: boolean;
  supportedTargets: WasmWasiTarget[];
  capabilityTier: WasmtimeCapabilityTier;
  sha256: string | null;
  checksumVerified: boolean | null;
  expectedSha256: string | null;
  reason: string | null;
  guidance: WasmtimeInstallGuidance | null;
  checkedCandidates: string[];
}

export type WasmtimeExecFileFn = (
  file: string,
  args: readonly string[],
  options: { env: Record<string, string>; timeout: number; windowsHide: boolean },
  callback: (error: ExecException | null, stdout: string, stderr: string) => void,
) => unknown;

export interface LocateWasmtimeOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  /** Highest-priority explicit `wasmtime` / `wasmtime.exe` path (overrides `ASTRA_NAVI_WASMTIME_BIN`). */
  explicitPath?: string;
  /** Bundled app resources directory containing packaged `wasmtime` binaries (priority #2). */
  bundledAppDir?: string;
  /** Optional caller-supplied SHA-256 hex digest pinned for the discovered binary. */
  expectedSha256?: string;
  /**
   * Optional checksum manifest mapping `"<version>:<platform>-<arch>"`, `"<platform>-<arch>"`,
   * or `"<platform>"` to canonical 64-hex SHA-256 digests.
   */
  checksumManifest?: Readonly<Record<string, string>>;
  /** When true, fail closed if no matching digest exists in `expectedSha256` / `checksumManifest`. */
  requireChecksumPin?: boolean;
  /** Compute SHA-256 digest of the located binary even when no pin is supplied (defaults to `false`; automatically enabled when `expectedSha256`, `checksumManifest`, or `requireChecksumPin` is set). */
  computeSha256?: boolean;
  /** Minimum required WASI target (`"wasi-0.2"` or `"wasi-0.3"`); defaults to `"wasi-0.2"`. */
  requireTarget?: WasmWasiTarget;
  /** Test hook replacing regular-file check. */
  isRegularFile?: (candidate: string) => boolean;
  /** Test hook replacing `execFile` for `--version` probing. */
  runExecFile?: WasmtimeExecFileFn;
  /** Test hook replacing streaming SHA-256 digest computation. */
  hashFile?: (filePath: string) => Promise<string>;
}

function isUncOrNetworkPath(candidate: string): boolean {
  return isNetworkPath(candidate) || /^(?:\\\\|\/\/)[^\\/\s]/.test(candidate);
}

function hasControlChars(candidate: string): boolean {
  for (let i = 0; i < candidate.length; i += 1) {
    const code = candidate.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isAbsoluteForPlatform(candidate: string, platform: NodeJS.Platform): boolean {
  if (!candidate || hasControlChars(candidate)) return false;
  if (isUncOrNetworkPath(candidate)) return false;
  return platform === "win32" ? win32.isAbsolute(candidate) : posix.isAbsolute(candidate);
}

/**
 * Whether `candidate` can name a file on this machine's disk: an explicit path, or a binary about
 * to be started. It may follow the requested platform's rules or this machine's own (the bare
 * `isAbsolute` is the host's): provisioning another platform's binary here hands over its real
 * path on this disk, such as `C:\...\linux-x64\wasmtime` on Windows. Paths this module builds
 * from PATH, a home or an app folder keep to the requested platform's rules alone.
 */
function isAbsoluteLocalFile(candidate: string, platform: NodeJS.Platform): boolean {
  if (isAbsoluteForPlatform(candidate, platform)) return true;
  if (!candidate || hasControlChars(candidate) || isUncOrNetworkPath(candidate)) return false;
  return isAbsoluteOnThisMachine(candidate);
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : posix.join(...parts);
}

function defaultIsRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Builds a minimal scrubbed host env for executing `wasmtime` safely. */
export function buildScrubbedProbeEnv(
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
  if (typeof tmpVal === "string" && posix.isAbsolute(tmpVal) && !hasControlChars(tmpVal)) {
    out["TMPDIR"] = tmpVal;
  }
  return out;
}

/**
 * Parses semantic version output from `wasmtime --version`
 * (e.g. `"wasmtime 51.0.1 (af889753a 2026-12-04)"` or `"wasmtime-cli 42.0.0-rc.1"`).
 */
export function parseWasmtimeVersionOutput(output: string): ParsedWasmtimeSemver | null {
  const match =
    /\bwasmtime(?:-[a-z0-9]+)?\s+v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\s+\(([0-9a-f]{6,40})[^)]*\))?/i.exec(
      output,
    );
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  const prerelease = match[4] ?? null;
  const commit = match[5] ?? null;
  const base = `${major}.${minor}.${patch}`;
  return {
    version: prerelease ? `${base}-${prerelease}` : base,
    major,
    minor,
    patch,
    prerelease,
    commit,
    raw: output.trim(),
  };
}

/**
 * Classifies WASI `0.2` and WASI `0.3` capabilities from a parsed Wasmtime version:
 * - `>= 24.0.0` => `wasi02Supported = true`
 * - `>= 42.0.0` => `wasi03Supported = true`
 * - `>= 46.0.0` => `wasi03DefaultEnabled = true`
 */
export function classifyWasmtimeCapabilities(
  parsed: Pick<ParsedWasmtimeSemver, "major" | "minor" | "patch">,
): WasmtimeCapabilityClassification {
  const wasi02Supported = parsed.major >= WASMTIME_WASI02_MIN_MAJOR;
  const wasi03Supported = parsed.major >= WASMTIME_WASI03_MIN_MAJOR;
  const wasi03DefaultEnabled = parsed.major >= WASMTIME_WASI03_RECOMMENDED_MAJOR;
  const supportedTargets: WasmWasiTarget[] = [];
  if (wasi02Supported) supportedTargets.push("wasi-0.2");
  if (wasi03Supported) supportedTargets.push("wasi-0.3");
  const tier: Exclude<WasmtimeCapabilityTier, "unavailable"> = wasi03Supported
    ? "wasi-0.3"
    : wasi02Supported
      ? "wasi-0.2"
      : "unsupported";
  return {
    wasi02Supported,
    wasi03Supported,
    wasi03DefaultEnabled,
    supportedTargets,
    tier,
  };
}

const HASH_CHUNK_BYTES = 256 * 1024;

async function hashOpenHandleSha256(handle: FileHandle): Promise<string> {
  const hash = createHash("sha256");
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  let offset = 0;
  for (;;) {
    const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, offset);
    if (bytesRead === 0) break;
    hash.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  return hash.digest("hex").toLowerCase();
}

/**
 * Computes a streaming lowercase 64-hex SHA-256 digest of a local binary file opened via
 * `openNoFollow` (refuses symlinks/reparse points and non-regular files).
 */
export async function computeBinarySha256(
  filePath: string,
  options: { platform?: NodeJS.Platform } = {},
): Promise<string> {
  const handle = await openNoFollow(
    filePath,
    fsConstants.O_RDONLY,
    undefined,
    options.platform ?? process.platform,
  );
  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) {
      throw new Error(`Refused non-regular binary file "${filePath}".`);
    }
    return await hashOpenHandleSha256(handle);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

interface PreSpawnHashCacheEntry {
  dev: bigint;
  ino: bigint;
  mtimeMs: bigint;
  mtimeNs: bigint;
  size: bigint;
  sha256: string;
}

const preSpawnHashCache = new Map<string, PreSpawnHashCacheEntry>();
const recordedWasmtimeDigests = new Map<string, string>();
const recordedAstraWasmHostDigests = new Map<string, string>();

export function resetWasmtimePreSpawnCacheForTest(): void {
  preSpawnHashCache.clear();
  recordedWasmtimeDigests.clear();
  recordedAstraWasmHostDigests.clear();
}

export function resetAstraWasmHostPreSpawnCacheForTest(): void {
  resetWasmtimePreSpawnCacheForTest();
}

/** Records a verified baseline SHA-256 digest for a discovered `astra-wasm-host` sidecar binary path. */
export function recordAstraWasmHostBinaryDigest(binaryPath: string, sha256: string): void {
  const clean = sha256.trim().toLowerCase();
  if (binaryPath && SHA256_HEX_RE.test(clean)) {
    recordedAstraWasmHostDigests.set(binaryPath, clean);
  }
}

/** Returns the recorded baseline SHA-256 digest for an `astra-wasm-host` binary path, if pinned/recorded. */
export function getRecordedAstraWasmHostBinaryDigest(binaryPath: string): string | null {
  return recordedAstraWasmHostDigests.get(binaryPath) ?? null;
}

/** Records a verified baseline SHA-256 digest for a discovered Wasmtime binary path. */
export function recordWasmtimeBinaryDigest(binaryPath: string, sha256: string): void {
  const clean = sha256.trim().toLowerCase();
  if (binaryPath && SHA256_HEX_RE.test(clean)) {
    recordedWasmtimeDigests.set(binaryPath, clean);
  }
}

/** Returns the recorded baseline SHA-256 digest for `binaryPath`, if one was pinned/recorded. */
export function getRecordedWasmtimeBinaryDigest(binaryPath: string): string | null {
  return recordedWasmtimeDigests.get(binaryPath) ?? null;
}

export interface WasmtimePreSpawnCheckOptions {
  /** Optional caller-supplied pinned 64-hex SHA-256 digest enforced via `timingSafeEqual`. */
  expectedSha256?: string | null;
  /** Platform for `openNoFollow` semantics (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** Bypass the `(dev, ino, mtimeMs, size)` cache and force a fresh hash read. */
  bypassCache?: boolean;
  /** Record the observed digest as baseline when no pin exists yet (default `true`). */
  recordIfUnpinned?: boolean;
}

export interface WasmtimePreSpawnCheckResult {
  ok: boolean;
  sha256: string | null;
  cacheHit: boolean;
  rehashed: boolean;
  statIdentity?: {
    dev: bigint;
    ino: bigint;
    mtimeMs: bigint;
    size: bigint;
  };
  reason: string | null;
}

/**
 * Enforces `openNoFollow` + `timingSafeEqual` SHA-256 verification right before `spawn()`.
 *
 * - Rejects symlinks/reparse points (`ELOOP`), non-regular files, UNC/network paths, and
 *   relative paths.
 * - Caches verified digests by `(dev, ino, mtimeMs, mtimeNs, size)` from `fstat` on the open
 *   file handle so warm runs avoid re-hashing ~65 MiB binaries while any file replacement or
 *   in-place modification immediately invalidates the cache and triggers a fresh re-hash.
 * - When a pinned digest is supplied (or previously recorded for `binaryPath`), compares in
 *   constant time (`timingSafeEqual`) and fails closed on drift/tampering.
 */
export async function verifyWasmtimeBinaryPreSpawn(
  binaryPath: string,
  options: WasmtimePreSpawnCheckOptions = {},
): Promise<WasmtimePreSpawnCheckResult> {
  const platform = options.platform ?? process.platform;
  if (!binaryPath || !isAbsoluteLocalFile(binaryPath, platform)) {
    return {
      ok: false,
      sha256: null,
      cacheHit: false,
      rehashed: false,
      reason: `Refused unsafe or non-absolute Wasmtime binary path "${withoutSecrets(String(binaryPath))}".`,
    };
  }

  let normalizedExpected: string | null = null;
  if (options.expectedSha256 !== undefined && options.expectedSha256 !== null) {
    const trimmed = options.expectedSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(trimmed)) {
      return {
        ok: false,
        sha256: null,
        cacheHit: false,
        rehashed: false,
        reason: "Expected Wasmtime SHA-256 digest must be a valid 64-character hex string.",
      };
    }
    normalizedExpected = trimmed;
  }

  let handle: FileHandle;
  try {
    handle = await openNoFollow(binaryPath, fsConstants.O_RDONLY, undefined, platform);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      return {
        ok: false,
        sha256: null,
        cacheHit: false,
        rehashed: false,
        reason: `Refused symlink at Wasmtime binary path "${withoutSecrets(binaryPath)}" before spawn.`,
      };
    }
    return {
      ok: false,
      sha256: null,
      cacheHit: false,
      rehashed: false,
      reason: `Could not open Wasmtime binary "${withoutSecrets(binaryPath)}" safely before spawn: ${withoutSecrets(
        err instanceof Error ? err.message : String(err),
      )}`,
    };
  }

  try {
    const st = await handle.stat({ bigint: true });
    if (!st.isFile()) {
      return {
        ok: false,
        sha256: null,
        cacheHit: false,
        rehashed: false,
        reason: `Refused non-regular Wasmtime binary "${withoutSecrets(binaryPath)}" before spawn.`,
      };
    }

    const statIdentity = {
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      size: st.size,
    };

    const cached = options.bypassCache ? undefined : preSpawnHashCache.get(binaryPath);
    const sameStat =
      cached !== undefined &&
      cached.dev === st.dev &&
      cached.ino === st.ino &&
      cached.mtimeMs === st.mtimeMs &&
      cached.mtimeNs === st.mtimeNs &&
      cached.size === st.size;

    let actualSha256: string;
    let cacheHit: boolean;
    let rehashed: boolean;
    if (sameStat) {
      actualSha256 = cached.sha256;
      cacheHit = true;
      rehashed = false;
    } else {
      actualSha256 = await hashOpenHandleSha256(handle);
      cacheHit = false;
      rehashed = true;
    }

    const pinnedDigest = normalizedExpected ?? recordedWasmtimeDigests.get(binaryPath) ?? null;
    if (pinnedDigest !== null) {
      if (!constantTimeHexEqual(actualSha256, pinnedDigest)) {
        return {
          ok: false,
          sha256: actualSha256,
          cacheHit,
          rehashed,
          statIdentity,
          reason: `Wasmtime binary SHA-256 tamper/drift detected before spawn for "${withoutSecrets(binaryPath)}": expected ${pinnedDigest.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}….`,
        };
      }
    } else if (options.recordIfUnpinned !== false) {
      recordedWasmtimeDigests.set(binaryPath, actualSha256);
    }

    preSpawnHashCache.set(binaryPath, {
      dev: st.dev,
      ino: st.ino,
      mtimeMs: st.mtimeMs,
      mtimeNs: st.mtimeNs,
      size: st.size,
      sha256: actualSha256,
    });

    return {
      ok: true,
      sha256: actualSha256,
      cacheHit,
      rehashed,
      statIdentity,
      reason: null,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function constantTimeHexEqual(aHex: string, bHex: string): boolean {
  if (!SHA256_HEX_RE.test(aHex) || !SHA256_HEX_RE.test(bHex)) return false;
  const aBuf = Buffer.from(aHex.toLowerCase(), "hex");
  const bBuf = Buffer.from(bHex.toLowerCase(), "hex");
  return aBuf.length === 32 && bBuf.length === 32 && timingSafeEqual(aBuf, bBuf);
}

/**
 * Verifies a local `wasmtime` binary against a pinned 64-hex SHA-256 digest using
 * constant-time comparison (`timingSafeEqual`).
 */
export async function verifyBinarySha256(
  filePath: string,
  expectedSha256: string,
  options: { hashFile?: (path: string) => Promise<string> } = {},
): Promise<WasmtimeChecksumVerification> {
  const normalizedExpected = typeof expectedSha256 === "string" ? expectedSha256.trim().toLowerCase() : "";
  if (!SHA256_HEX_RE.test(normalizedExpected)) {
    return {
      ok: false,
      expectedSha256: normalizedExpected,
      actualSha256: null,
      reason: "Expected SHA-256 digest must be a 64-character hexadecimal string.",
    };
  }
  const hasher = options.hashFile ?? computeBinarySha256;
  let actual: string;
  try {
    actual = (await hasher(filePath)).trim().toLowerCase();
  } catch (err) {
    return {
      ok: false,
      expectedSha256: normalizedExpected,
      actualSha256: null,
      reason: `Failed to compute SHA-256 for "${filePath}": ${withoutSecrets(
        err instanceof Error ? err.message : String(err),
      )}`,
    };
  }
  if (!SHA256_HEX_RE.test(actual)) {
    return {
      ok: false,
      expectedSha256: normalizedExpected,
      actualSha256: null,
      reason: `Computed digest for "${filePath}" was not a valid 64-character SHA-256 hex string.`,
    };
  }
  if (!constantTimeHexEqual(actual, normalizedExpected)) {
    return {
      ok: false,
      expectedSha256: normalizedExpected,
      actualSha256: actual,
      reason: `SHA-256 mismatch for "${filePath}": expected ${normalizedExpected.slice(0, 12)}…, got ${actual.slice(0, 12)}….`,
    };
  }
  return {
    ok: true,
    expectedSha256: normalizedExpected,
    actualSha256: actual,
    reason: null,
  };
}

/**
 * Returns truthful, per-OS install or upgrade guidance for `wasmtime`.
 * Astra NEVER downloads runtime binaries silently in the background (`autoDownloadSupported: false`).
 */
export function getWasmtimeInstallGuidance(
  platform: NodeJS.Platform = process.platform,
  options: { currentVersion?: string | null; requiredTarget?: WasmWasiTarget } = {},
): WasmtimeInstallGuidance {
  const action: "install" | "upgrade" = options.currentVersion ? "upgrade" : "install";
  const targetLabel =
    options.requiredTarget === "wasi-0.3"
      ? `WASI 0.3 (Wasmtime >= ${WASMTIME_WASI03_MIN_MAJOR}.0.0, recommended >= ${WASMTIME_WASI03_RECOMMENDED_MAJOR}.0.0)`
      : `WASI 0.2/0.3 (Wasmtime >= ${WASMTIME_WASI02_MIN_MAJOR}.0.0 for WASI 0.2, >= ${WASMTIME_WASI03_MIN_MAJOR}.0.0 for WASI 0.3)`;
  const prefix = options.currentVersion
    ? `Detected Wasmtime ${options.currentVersion}; upgrade to support ${targetLabel}.`
    : `Wasmtime was not found on this machine. Install Wasmtime to support ${targetLabel}.`;

  if (platform === "win32") {
    return {
      platform,
      action,
      summary: `${prefix} Astra never downloads Wasmtime automatically; install manually via winget or the official GitHub release archive.`,
      commands: [
        action === "upgrade"
          ? "winget upgrade BytecodeAlliance.Wasmtime"
          : "winget install BytecodeAlliance.Wasmtime",
        "# Or extract the official x86_64-windows release zip into %USERPROFILE%\\.wasmtime\\bin\\wasmtime.exe",
      ],
      manualUrl: WASMTIME_OFFICIAL_INSTALL_URL,
      releasesUrl: WASMTIME_RELEASES_URL,
      expectedBinaryPath: "%USERPROFILE%\\.wasmtime\\bin\\wasmtime.exe",
      envOverrideHint: 'setx ASTRA_NAVI_WASMTIME_BIN "C:\\path\\to\\wasmtime.exe"',
      autoDownloadSupported: false,
    };
  }

  if (platform === "darwin") {
    return {
      platform,
      action,
      summary: `${prefix} Astra never downloads Wasmtime automatically; install manually via Homebrew or the official Wasmtime installer.`,
      commands: [
        action === "upgrade" ? "brew upgrade wasmtime" : "brew install wasmtime",
        "curl https://wasmtime.dev/install.sh -sSf | bash",
      ],
      manualUrl: WASMTIME_OFFICIAL_INSTALL_URL,
      releasesUrl: WASMTIME_RELEASES_URL,
      expectedBinaryPath: "~/.wasmtime/bin/wasmtime",
      envOverrideHint: 'export ASTRA_NAVI_WASMTIME_BIN="/opt/homebrew/bin/wasmtime"',
      autoDownloadSupported: false,
    };
  }

  return {
    platform,
    action,
    summary: `${prefix} Astra never downloads Wasmtime automatically; install manually via the official Wasmtime installer or release tarball.`,
    commands: [
      "curl https://wasmtime.dev/install.sh -sSf | bash",
      "# Verify installation:",
      "~/.wasmtime/bin/wasmtime --version",
    ],
    manualUrl: WASMTIME_OFFICIAL_INSTALL_URL,
    releasesUrl: WASMTIME_RELEASES_URL,
    expectedBinaryPath: "~/.wasmtime/bin/wasmtime",
    envOverrideHint: 'export ASTRA_NAVI_WASMTIME_BIN="$HOME/.wasmtime/bin/wasmtime"',
    autoDownloadSupported: false,
  };
}

interface CandidateEntry {
  path: string;
  source: WasmtimeBinarySource;
}

function buildSearchCandidates(options: {
  platform: NodeJS.Platform;
  arch: string;
  env: Readonly<Record<string, string | undefined>>;
  homeDir: string;
  bundledAppDir?: string;
  allowProcessResourcesPath?: boolean;
}): CandidateEntry[] {
  const { platform, arch, env, homeDir } = options;
  const exeName = platform === "win32" ? "wasmtime.exe" : "wasmtime";
  const list: CandidateEntry[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | undefined | null, source: WasmtimeBinarySource): void => {
    if (!candidate) return;
    if (!isAbsoluteForPlatform(candidate, platform)) return;
    if (seen.has(candidate)) return;
    seen.add(candidate);
    list.push({ path: candidate, source });
  };

  // Priority 2: Bundled app binary (explicit bundledAppDir, ASTRA_NAVI_RESOURCES_PATH, or Electron resourcesPath)
  const procResources =
    options.allowProcessResourcesPath &&
    typeof (process as { resourcesPath?: unknown }).resourcesPath === "string"
      ? ((process as { resourcesPath?: string }).resourcesPath ?? "").trim()
      : "";
  const bundledDir = (
    options.bundledAppDir ??
    env["ASTRA_NAVI_RESOURCES_PATH"] ??
    procResources
  ).trim();
  if (bundledDir && isAbsoluteForPlatform(bundledDir, platform)) {
    push(joinForPlatform(platform, bundledDir, "bin", exeName), "bundled");
    push(joinForPlatform(platform, bundledDir, "wasmtime", `${platform}-${arch}`, exeName), "bundled");
    push(joinForPlatform(platform, bundledDir, "wasmtime", exeName), "bundled");
  }

  // Priority 3: ~/.wasmtime/bin/wasmtime(.exe) (and user-local bin on Unix)
  if (homeDir && isAbsoluteForPlatform(homeDir, platform)) {
    push(joinForPlatform(platform, homeDir, ".wasmtime", "bin", exeName), "user-home");
    if (platform !== "win32") {
      push(joinForPlatform(platform, homeDir, ".local", "bin", exeName), "user-home");
    }
  }

  // Priority 4: PATH (strictly absolute, non-UNC entries, zero shell resolution)
  const rawPath = env["PATH"] ?? env["Path"] ?? "";
  const pathSep = platform === "win32" ? ";" : ":";
  for (const rawEntry of rawPath.split(pathSep)) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || dir === ".") continue;
    if (!isAbsoluteForPlatform(dir, platform)) continue;
    push(joinForPlatform(platform, dir, exeName), "path");
  }

  // Standard OS install locations as fallback when PATH is scrubbed or minimal
  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"]?.trim();
    if (localAppData) {
      push(joinForPlatform("win32", localAppData, "Programs", "wasmtime", exeName), "path");
      push(joinForPlatform("win32", localAppData, "wasmtime", "bin", exeName), "path");
    }
    const programFiles = env["ProgramFiles"]?.trim();
    if (programFiles) {
      push(joinForPlatform("win32", programFiles, "Wasmtime", "bin", exeName), "path");
      push(joinForPlatform("win32", programFiles, "Wasmtime", exeName), "path");
    }
  } else {
    if (platform === "darwin") {
      push("/opt/homebrew/bin/wasmtime", "path");
    }
    push("/usr/local/bin/wasmtime", "path");
    push("/usr/bin/wasmtime", "path");
  }

  return list;
}

export interface ResolveWasmtimeCandidateOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  explicitPath?: string;
  bundledAppDir?: string;
  isRegularFile?: (candidate: string) => boolean;
}

export type ResolveWasmtimeCandidateResult =
  | {
      ok: true;
      binaryPath: string;
      source: WasmtimeBinarySource;
      checkedCandidates: string[];
    }
  | {
      ok: false;
      source: WasmtimeBinarySource | null;
      reason: string;
      checkedCandidates: string[];
    };

/**
 * Pure deterministic candidate resolver shared by `locateWasmtime()` and `wasmPluginHost.ts`.
 * Search order: explicit -> bundled app resources -> `~/.wasmtime/bin` -> `PATH` / standard OS dirs.
 */
export function resolveWasmtimeCandidate(
  options: ResolveWasmtimeCandidateOptions = {},
): ResolveWasmtimeCandidateResult {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const checkFile = options.isRegularFile ?? defaultIsRegularFile;
  const checkedCandidates: string[] = [];

  const homeDir =
    options.homeDir?.trim() ||
    (platform === "win32" ? env["USERPROFILE"]?.trim() : env["HOME"]?.trim()) ||
    env["HOME"]?.trim() ||
    homedir();

  const explicitRaw = (options.explicitPath ?? env["ASTRA_NAVI_WASMTIME_BIN"] ?? "").trim();
  if (explicitRaw) {
    checkedCandidates.push(explicitRaw);
    if (hasControlChars(explicitRaw)) {
      return {
        ok: false,
        source: "explicit",
        reason: "Refused explicit Wasmtime path containing control characters.",
        checkedCandidates,
      };
    }
    if (isUncOrNetworkPath(explicitRaw)) {
      return {
        ok: false,
        source: "explicit",
        reason: `Refused Wasmtime binary on a network/UNC path ("${explicitRaw}").`,
        checkedCandidates,
      };
    }
    if (!isAbsoluteLocalFile(explicitRaw, platform)) {
      return {
        ok: false,
        source: "explicit",
        reason: `Configured Wasmtime path must be an absolute local path (got "${explicitRaw}").`,
        checkedCandidates,
      };
    }
    if (!checkFile(explicitRaw)) {
      return {
        ok: false,
        source: "explicit",
        reason: `Configured Wasmtime binary was not found at "${explicitRaw}".`,
        checkedCandidates,
      };
    }
    return {
      ok: true,
      binaryPath: explicitRaw,
      source: "explicit",
      checkedCandidates,
    };
  }

  const candidates = buildSearchCandidates({
    platform,
    arch,
    env,
    homeDir,
    ...(options.bundledAppDir ? { bundledAppDir: options.bundledAppDir } : {}),
    allowProcessResourcesPath:
      options.env === undefined && options.platform === undefined && options.isRegularFile === undefined,
  });
  for (const candidate of candidates) {
    checkedCandidates.push(candidate.path);
    if (checkFile(candidate.path)) {
      return {
        ok: true,
        binaryPath: candidate.path,
        source: candidate.source,
        checkedCandidates,
      };
    }
  }

  const exeName = platform === "win32" ? "wasmtime.exe" : "wasmtime";
  return {
    ok: false,
    source: null,
    reason: `Wasmtime (${exeName}) was not found in bundled app directory, ~/.wasmtime/bin, or PATH.`,
    checkedCandidates,
  };
}

function resolveExpectedDigest(
  options: LocateWasmtimeOptions,
  version: string,
  platform: NodeJS.Platform,
  arch: string,
): string | null {
  if (options.expectedSha256 !== undefined) {
    return options.expectedSha256.trim().toLowerCase();
  }
  const manifest = options.checksumManifest;
  if (!manifest) return null;
  const keys = [`${version}:${platform}-${arch}`, `${platform}-${arch}`, platform];
  for (const key of keys) {
    const val = manifest[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim().toLowerCase();
    }
  }
  return null;
}

/**
 * Discovers, probes, classifies, and optionally SHA-256 verifies a local `wasmtime` binary
 * across Linux, Windows, and macOS in deterministic search order:
 * 1. Explicit configured path (`explicitPath` or `ASTRA_NAVI_WASMTIME_BIN`)
 * 2. Bundled app binary (`bundledAppDir` or `ASTRA_NAVI_RESOURCES_PATH`)
 * 3. `~/.wasmtime/bin/wasmtime(.exe)`
 * 4. `PATH` (via `execFile`, zero shell interpolation)
 */
export async function locateWasmtime(
  options: LocateWasmtimeOptions = {},
): Promise<WasmtimeLocatorResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const requireTarget: WasmWasiTarget = options.requireTarget ?? "wasi-0.2";
  const checkedCandidates: string[] = [];

  const homeDir =
    options.homeDir?.trim() ||
    (platform === "win32" ? env["USERPROFILE"]?.trim() : env["HOME"]?.trim()) ||
    env["HOME"]?.trim() ||
    homedir();

  const makeFailure = (
    reason: string,
    extra: Partial<WasmtimeLocatorResult> = {},
  ): WasmtimeLocatorResult => {
    const currentVersion = extra.version ?? null;
    return {
      ok: false,
      found: extra.found ?? false,
      binaryPath: extra.binaryPath ?? null,
      source: extra.source ?? null,
      platform,
      arch,
      version: currentVersion,
      parsedVersion: extra.parsedVersion ?? null,
      wasi02Supported: extra.wasi02Supported ?? false,
      wasi03Supported: extra.wasi03Supported ?? false,
      wasi03DefaultEnabled: extra.wasi03DefaultEnabled ?? false,
      supportedTargets: extra.supportedTargets ?? [],
      capabilityTier: extra.capabilityTier ?? "unavailable",
      sha256: extra.sha256 ?? null,
      checksumVerified: extra.checksumVerified ?? null,
      expectedSha256: extra.expectedSha256 ?? null,
      reason,
      guidance: getWasmtimeInstallGuidance(platform, {
        currentVersion,
        requiredTarget: requireTarget,
      }),
      checkedCandidates,
    };
  };

  // Priority 1..4: Delegate candidate selection to resolveWasmtimeCandidate (fail-closed on explicit)
  const resolvedCandidate = resolveWasmtimeCandidate({
    platform,
    arch,
    env,
    homeDir,
    ...(options.explicitPath !== undefined ? { explicitPath: options.explicitPath } : {}),
    ...(options.bundledAppDir !== undefined ? { bundledAppDir: options.bundledAppDir } : {}),
    ...(options.isRegularFile !== undefined ? { isRegularFile: options.isRegularFile } : {}),
  });
  checkedCandidates.push(...resolvedCandidate.checkedCandidates);
  if (!resolvedCandidate.ok) {
    return makeFailure(resolvedCandidate.reason, {
      ...(resolvedCandidate.source ? { source: resolvedCandidate.source } : {}),
    });
  }
  const chosen: CandidateEntry = {
    path: resolvedCandidate.binaryPath,
    source: resolvedCandidate.source,
  };

  // Probe version strictly via execFile (zero shell interpolation)
  const runExec: WasmtimeExecFileFn =
    options.runExecFile ??
    ((file, args, opts, cb) => {
      execFile(file, [...args], opts, cb);
    });

  const probe = await new Promise<{
    error: ExecException | null;
    stdout: string;
    stderr: string;
  }>((resolveProbe) => {
    try {
      runExec(
        chosen.path,
        ["--version"],
        {
          env: buildScrubbedProbeEnv(platform, env),
          timeout: WASMTIME_VERSION_TIMEOUT_MS,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          resolveProbe({ error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    } catch (err) {
      resolveProbe({
        error: err as ExecException,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      });
    }
  });

  if (probe.error) {
    const detail = withoutSecrets(
      (probe.stderr || probe.error.message || "failed to run wasmtime --version").trim(),
    );
    return makeFailure(
      `Wasmtime binary at "${chosen.path}" could not be executed: ${detail}`,
      { found: true, binaryPath: chosen.path, source: chosen.source },
    );
  }

  const parsed = parseWasmtimeVersionOutput(`${probe.stdout}\n${probe.stderr}`);
  if (!parsed) {
    return makeFailure(`Could not parse Wasmtime version output from "${chosen.path} --version".`, {
      found: true,
      binaryPath: chosen.path,
      source: chosen.source,
    });
  }

  const caps = classifyWasmtimeCapabilities(parsed);
  const expectedDigest = resolveExpectedDigest(options, parsed.version, platform, arch);
  const shouldHash =
    options.computeSha256 === true || expectedDigest !== null || options.requireChecksumPin === true;

  let actualSha256: string | null = null;
  let checksumVerified: boolean | null = null;

  if (options.requireChecksumPin && expectedDigest === null) {
    return makeFailure(
      `No pinned SHA-256 checksum found for Wasmtime ${parsed.version} (${platform}-${arch}).`,
      {
        found: true,
        binaryPath: chosen.path,
        source: chosen.source,
        version: parsed.version,
        parsedVersion: parsed,
        wasi02Supported: caps.wasi02Supported,
        wasi03Supported: caps.wasi03Supported,
        wasi03DefaultEnabled: caps.wasi03DefaultEnabled,
        supportedTargets: caps.supportedTargets,
        capabilityTier: caps.tier,
        checksumVerified: false,
      },
    );
  }

  if (expectedDigest !== null) {
    const verified = await verifyBinarySha256(chosen.path, expectedDigest, {
      ...(options.hashFile ? { hashFile: options.hashFile } : {}),
    });
    actualSha256 = verified.actualSha256;
    checksumVerified = verified.ok;
    if (!verified.ok) {
      return makeFailure(verified.reason ?? "Wasmtime binary SHA-256 verification failed.", {
        found: true,
        binaryPath: chosen.path,
        source: chosen.source,
        version: parsed.version,
        parsedVersion: parsed,
        wasi02Supported: caps.wasi02Supported,
        wasi03Supported: caps.wasi03Supported,
        wasi03DefaultEnabled: caps.wasi03DefaultEnabled,
        supportedTargets: caps.supportedTargets,
        capabilityTier: caps.tier,
        sha256: actualSha256,
        checksumVerified: false,
        expectedSha256: verified.expectedSha256,
      });
    }
  } else if (shouldHash) {
    const hasher = options.hashFile ?? computeBinarySha256;
    try {
      actualSha256 = (await hasher(chosen.path)).trim().toLowerCase();
    } catch (err) {
      return makeFailure(
        `Failed to compute SHA-256 digest for "${chosen.path}": ${withoutSecrets(
          err instanceof Error ? err.message : String(err),
        )}`,
        {
          found: true,
          binaryPath: chosen.path,
          source: chosen.source,
          version: parsed.version,
          parsedVersion: parsed,
          wasi02Supported: caps.wasi02Supported,
          wasi03Supported: caps.wasi03Supported,
          wasi03DefaultEnabled: caps.wasi03DefaultEnabled,
          supportedTargets: caps.supportedTargets,
          capabilityTier: caps.tier,
        },
      );
    }
  }

  const meetsRequirement =
    requireTarget === "wasi-0.3" ? caps.wasi03Supported : caps.wasi02Supported;
  if (!meetsRequirement) {
    const needed =
      requireTarget === "wasi-0.3"
        ? `Wasmtime ${WASMTIME_WASI03_MIN_MAJOR}.0.0+ (recommended ${WASMTIME_WASI03_RECOMMENDED_MAJOR}+) for WASI 0.3`
        : `Wasmtime ${WASMTIME_WASI02_MIN_MAJOR}.0.0+ for WASI 0.2`;
    return makeFailure(
      `Wasmtime ${parsed.version} at "${chosen.path}" does not meet ${needed}.`,
      {
        found: true,
        binaryPath: chosen.path,
        source: chosen.source,
        version: parsed.version,
        parsedVersion: parsed,
        wasi02Supported: caps.wasi02Supported,
        wasi03Supported: caps.wasi03Supported,
        wasi03DefaultEnabled: caps.wasi03DefaultEnabled,
        supportedTargets: caps.supportedTargets,
        capabilityTier: caps.tier,
        sha256: actualSha256,
        checksumVerified,
        expectedSha256: expectedDigest,
      },
    );
  }

  if (actualSha256 && options.hashFile === undefined) {
    recordWasmtimeBinaryDigest(chosen.path, actualSha256);
  }

  return {
    ok: true,
    found: true,
    binaryPath: chosen.path,
    source: chosen.source,
    platform,
    arch,
    version: parsed.version,
    parsedVersion: parsed,
    wasi02Supported: caps.wasi02Supported,
    wasi03Supported: caps.wasi03Supported,
    wasi03DefaultEnabled: caps.wasi03DefaultEnabled,
    supportedTargets: caps.supportedTargets,
    capabilityTier: caps.tier,
    sha256: actualSha256,
    checksumVerified,
    expectedSha256: expectedDigest,
    reason: null,
    guidance: caps.wasi03Supported
      ? null
      : getWasmtimeInstallGuidance(platform, {
          currentVersion: parsed.version,
          requiredTarget: "wasi-0.3",
        }),
    checkedCandidates,
  };
}

// =========================================================================
// Lean Rust `astra-wasm-host` Sidecar Discovery & Verification (`P5-5`)
// =========================================================================

export const ASTRA_WASM_HOST_MIN_MINOR_VERSION = { major: 0, minor: 4, patch: 0 } as const;

export type AstraWasmHostBinarySource = WasmtimeBinarySource;

export interface ParsedAstraWasmHostVersion {
  version: string;
  major: number;
  minor: number;
  patch: number;
  features: string[];
  wasi02Supported: boolean;
  wasi03Supported: boolean;
  raw: string;
}

export interface AstraWasmHostLocatorResult {
  ok: boolean;
  found: boolean;
  binaryPath: string | null;
  source: AstraWasmHostBinarySource | null;
  platform: NodeJS.Platform;
  arch: string;
  version: string | null;
  parsedVersion: ParsedAstraWasmHostVersion | null;
  wasi02Supported: boolean;
  wasi03Supported: boolean;
  supportedTargets: WasmWasiTarget[];
  sha256: string | null;
  checksumVerified: boolean | null;
  expectedSha256: string | null;
  reason: string | null;
  checkedCandidates: string[];
}

export interface LocateAstraWasmHostOptions {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Readonly<Record<string, string | undefined>>;
  homeDir?: string;
  /** Highest-priority explicit `astra-wasm-host(.exe)` path (overrides `ASTRA_NAVI_WASM_HOST_BIN`). */
  explicitPath?: string;
  /** Bundled app resources directory containing packaged `astra-wasm-host` binaries (priority #2). */
  bundledAppDir?: string;
  /** Optional caller-supplied SHA-256 hex digest pinned for the discovered sidecar binary. */
  expectedSha256?: string;
  /** Optional checksum manifest mapping `"<version>:<platform>-<arch>"`, `"<platform>-<arch>"`, or `"<platform>"`. */
  checksumManifest?: Readonly<Record<string, string>>;
  /** When true, fail closed if no matching digest exists in `expectedSha256` / `checksumManifest`. */
  requireChecksumPin?: boolean;
  /** Compute SHA-256 digest of the located binary via `openNoFollow` even when no pin is supplied. */
  computeSha256?: boolean;
  /** Required WASI target (`"wasi-0.2"` or `"wasi-0.3"`); defaults to `"wasi-0.2"`. */
  requireTarget?: WasmWasiTarget;
  /** Test hook replacing regular-file check. */
  isRegularFile?: (candidate: string) => boolean;
  /** Test hook replacing `execFile` for `--version` probing. */
  runExecFile?: WasmtimeExecFileFn;
  /** Test hook replacing streaming SHA-256 digest computation. */
  hashFile?: (filePath: string) => Promise<string>;
}

/**
 * Parses `astra-wasm-host --version` output, e.g.:
 * `"astra-wasm-host 0.4.0 (wasi-0.2,wasi-0.3; protocol=AWHF/1+ndjson)"`.
 */
export function parseAstraWasmHostVersionOutput(
  output: string,
): ParsedAstraWasmHostVersion | null {
  const match =
    /\bastra-wasm-host\s+v?(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\s*\(([^)]*)\))?/i.exec(
      output,
    );
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const patch = Number.parseInt(match[3], 10);
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
  const metaSection = (match[4] ?? "").split(";")[0] ?? "";
  const features = metaSection
    .split(/[,\s]+/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const wasi02Supported =
    features.length === 0 || features.includes("wasi-0.2") || features.includes("wasi-p2");
  const wasi03Supported = features.includes("wasi-0.3") || features.includes("wasi-p3");
  return {
    version: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    features,
    wasi02Supported,
    wasi03Supported,
    raw: output.trim(),
  };
}

function buildAstraWasmHostCandidates(options: {
  platform: NodeJS.Platform;
  arch: string;
  env: Readonly<Record<string, string | undefined>>;
  homeDir: string;
  bundledAppDir?: string;
  allowProcessResourcesPath?: boolean;
}): CandidateEntry[] {
  const { platform, arch, env, homeDir } = options;
  const exeName = platform === "win32" ? "astra-wasm-host.exe" : "astra-wasm-host";
  const list: CandidateEntry[] = [];
  const seen = new Set<string>();
  const push = (candidate: string | undefined | null, source: AstraWasmHostBinarySource): void => {
    if (!candidate) return;
    if (!isAbsoluteForPlatform(candidate, platform)) return;
    if (seen.has(candidate)) return;
    seen.add(candidate);
    list.push({ path: candidate, source });
  };

  // Priority 2: Bundled app binary
  const procResources =
    options.allowProcessResourcesPath &&
    typeof (process as { resourcesPath?: unknown }).resourcesPath === "string"
      ? ((process as { resourcesPath?: string }).resourcesPath ?? "").trim()
      : "";
  const bundledDir = (
    options.bundledAppDir ??
    env["ASTRA_NAVI_RESOURCES_PATH"] ??
    procResources
  ).trim();
  if (bundledDir && isAbsoluteForPlatform(bundledDir, platform)) {
    push(joinForPlatform(platform, bundledDir, "bin", exeName), "bundled");
    push(
      joinForPlatform(platform, bundledDir, "hands", "astra-wasm-host", `${platform}-${arch}`, exeName),
      "bundled",
    );
    push(joinForPlatform(platform, bundledDir, "wasm-host", `${platform}-${arch}`, exeName), "bundled");
    push(joinForPlatform(platform, bundledDir, "wasm-host", exeName), "bundled");
    push(joinForPlatform(platform, bundledDir, exeName), "bundled");
  }

  // Priority 3: User-local Astra bin dirs
  if (homeDir && isAbsoluteForPlatform(homeDir, platform)) {
    push(joinForPlatform(platform, homeDir, ".astra-navi", "bin", exeName), "user-home");
    if (platform !== "win32") {
      push(joinForPlatform(platform, homeDir, ".local", "bin", exeName), "user-home");
    }
  }

  // Priority 4: PATH (strictly absolute, non-UNC entries, zero shell resolution)
  const rawPath = env["PATH"] ?? env["Path"] ?? "";
  const pathSep = platform === "win32" ? ";" : ":";
  for (const rawEntry of rawPath.split(pathSep)) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (!dir || dir === ".") continue;
    if (!isAbsoluteForPlatform(dir, platform)) continue;
    push(joinForPlatform(platform, dir, exeName), "path");
  }

  return list;
}

/**
 * Pure deterministic candidate resolver for the lean Rust `astra-wasm-host` sidecar.
 * Search order: explicit (`ASTRA_NAVI_WASM_HOST_BIN`) -> bundled app resources -> `~/.astra-navi/bin` -> `PATH`.
 */
export function resolveAstraWasmHostCandidate(
  options: ResolveWasmtimeCandidateOptions = {},
): ResolveWasmtimeCandidateResult {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const checkFile = options.isRegularFile ?? defaultIsRegularFile;
  const checkedCandidates: string[] = [];

  const homeDir =
    options.homeDir?.trim() ||
    (platform === "win32" ? env["USERPROFILE"]?.trim() : env["HOME"]?.trim()) ||
    env["HOME"]?.trim() ||
    homedir();

  const explicitRaw = (options.explicitPath ?? env["ASTRA_NAVI_WASM_HOST_BIN"] ?? "").trim();
  if (explicitRaw) {
    checkedCandidates.push(explicitRaw);
    if (hasControlChars(explicitRaw)) {
      return {
        ok: false,
        source: "explicit",
        reason: "Refused explicit astra-wasm-host path containing control characters.",
        checkedCandidates,
      };
    }
    if (isUncOrNetworkPath(explicitRaw)) {
      return {
        ok: false,
        source: "explicit",
        reason: `Refused astra-wasm-host binary on a network/UNC path ("${explicitRaw}").`,
        checkedCandidates,
      };
    }
    if (!isAbsoluteLocalFile(explicitRaw, platform)) {
      return {
        ok: false,
        source: "explicit",
        reason: `Configured astra-wasm-host path must be an absolute local path (got "${explicitRaw}").`,
        checkedCandidates,
      };
    }
    if (!checkFile(explicitRaw)) {
      return {
        ok: false,
        source: "explicit",
        reason: `Configured astra-wasm-host binary was not found at "${explicitRaw}".`,
        checkedCandidates,
      };
    }
    return {
      ok: true,
      binaryPath: explicitRaw,
      source: "explicit",
      checkedCandidates,
    };
  }

  const candidates = buildAstraWasmHostCandidates({
    platform,
    arch,
    env,
    homeDir,
    ...(options.bundledAppDir ? { bundledAppDir: options.bundledAppDir } : {}),
    allowProcessResourcesPath:
      options.env === undefined && options.platform === undefined && options.isRegularFile === undefined,
  });
  for (const candidate of candidates) {
    checkedCandidates.push(candidate.path);
    if (checkFile(candidate.path)) {
      return {
        ok: true,
        binaryPath: candidate.path,
        source: candidate.source,
        checkedCandidates,
      };
    }
  }

  const exeName = platform === "win32" ? "astra-wasm-host.exe" : "astra-wasm-host";
  return {
    ok: false,
    source: null,
    reason: `astra-wasm-host (${exeName}) was not found in bundled app directory, ~/.astra-navi/bin, or PATH.`,
    checkedCandidates,
  };
}

/**
 * Enforces `openNoFollow` + `timingSafeEqual` SHA-256 verification immediately before spawning
 * the `astra-wasm-host` sidecar binary (sharing the exact `(dev, ino, mtimeMs, mtimeNs, size)`
 * drift-invalidated cache and symlink refusal semantics of `verifyWasmtimeBinaryPreSpawn`).
 */
export async function verifyAstraWasmHostBinaryPreSpawn(
  binaryPath: string,
  options: WasmtimePreSpawnCheckOptions = {},
): Promise<WasmtimePreSpawnCheckResult> {
  const effectiveExpected =
    options.expectedSha256 !== undefined
      ? options.expectedSha256
      : (recordedAstraWasmHostDigests.get(binaryPath) ?? undefined);
  const res = await verifyWasmtimeBinaryPreSpawn(binaryPath, {
    ...options,
    ...(effectiveExpected !== undefined ? { expectedSha256: effectiveExpected } : {}),
    recordIfUnpinned: false,
  });
  if (
    res.ok &&
    res.sha256 &&
    effectiveExpected === undefined &&
    options.recordIfUnpinned !== false
  ) {
    recordedAstraWasmHostDigests.set(binaryPath, res.sha256);
  }
  return res;
}

function resolveExpectedSidecarDigest(
  options: LocateAstraWasmHostOptions,
  version: string,
  platform: NodeJS.Platform,
  arch: string,
): string | null {
  if (options.expectedSha256 !== undefined) {
    return options.expectedSha256.trim().toLowerCase();
  }
  const manifest = options.checksumManifest;
  if (!manifest) return null;
  const keys = [`${version}:${platform}-${arch}`, `${platform}-${arch}`, platform];
  for (const key of keys) {
    const val = manifest[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim().toLowerCase();
    }
  }
  return null;
}

/**
 * Discovers, probes (`--version`), classifies WASI 0.2/0.3 feature support, and optionally
 * verifies (`openNoFollow` + `timingSafeEqual` SHA-256) the lean Rust `astra-wasm-host` sidecar.
 */
export async function locateAstraWasmHost(
  options: LocateAstraWasmHostOptions = {},
): Promise<AstraWasmHostLocatorResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const requireTarget: WasmWasiTarget = options.requireTarget ?? "wasi-0.2";
  const checkedCandidates: string[] = [];

  const homeDir =
    options.homeDir?.trim() ||
    (platform === "win32" ? env["USERPROFILE"]?.trim() : env["HOME"]?.trim()) ||
    env["HOME"]?.trim() ||
    homedir();

  const makeFailure = (
    reason: string,
    extra: Partial<AstraWasmHostLocatorResult> = {},
  ): AstraWasmHostLocatorResult => ({
    ok: false,
    found: extra.found ?? false,
    binaryPath: extra.binaryPath ?? null,
    source: extra.source ?? null,
    platform,
    arch,
    version: extra.version ?? null,
    parsedVersion: extra.parsedVersion ?? null,
    wasi02Supported: extra.wasi02Supported ?? false,
    wasi03Supported: extra.wasi03Supported ?? false,
    supportedTargets: extra.supportedTargets ?? [],
    sha256: extra.sha256 ?? null,
    checksumVerified: extra.checksumVerified ?? null,
    expectedSha256: extra.expectedSha256 ?? null,
    reason,
    checkedCandidates,
  });

  const resolved = resolveAstraWasmHostCandidate({
    platform,
    arch,
    env,
    homeDir,
    ...(options.explicitPath !== undefined ? { explicitPath: options.explicitPath } : {}),
    ...(options.bundledAppDir !== undefined ? { bundledAppDir: options.bundledAppDir } : {}),
    ...(options.isRegularFile !== undefined ? { isRegularFile: options.isRegularFile } : {}),
  });
  checkedCandidates.push(...resolved.checkedCandidates);
  if (!resolved.ok) {
    return makeFailure(resolved.reason, {
      ...(resolved.source ? { source: resolved.source } : {}),
    });
  }

  const chosen: CandidateEntry = {
    path: resolved.binaryPath,
    source: resolved.source,
  };

  const runExec: WasmtimeExecFileFn =
    options.runExecFile ??
    ((file, args, opts, cb) => {
      execFile(file, [...args], opts, cb);
    });

  const probe = await new Promise<{
    error: ExecException | null;
    stdout: string;
    stderr: string;
  }>((resolveProbe) => {
    try {
      runExec(
        chosen.path,
        ["--version"],
        {
          env: buildScrubbedProbeEnv(platform, env),
          timeout: WASMTIME_VERSION_TIMEOUT_MS,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          resolveProbe({ error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        },
      );
    } catch (err) {
      resolveProbe({
        error: err as ExecException,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      });
    }
  });

  if (probe.error) {
    const detail = withoutSecrets(
      (probe.stderr || probe.error.message || "failed to run astra-wasm-host --version").trim(),
    );
    return makeFailure(
      `astra-wasm-host binary at "${chosen.path}" could not be executed: ${detail}`,
      {
        found: true,
        binaryPath: chosen.path,
        source: chosen.source,
      },
    );
  }

  const parsed = parseAstraWasmHostVersionOutput(`${probe.stdout}\n${probe.stderr}`);
  if (!parsed) {
    return makeFailure(
      `Could not parse astra-wasm-host version output from "${chosen.path} --version".`,
      { found: true, binaryPath: chosen.path, source: chosen.source },
    );
  }

  const supportedTargets: WasmWasiTarget[] = [];
  if (parsed.wasi02Supported) supportedTargets.push("wasi-0.2");
  if (parsed.wasi03Supported) supportedTargets.push("wasi-0.3");

  const expectedDigest = resolveExpectedSidecarDigest(options, parsed.version, platform, arch);
  const shouldHash =
    options.computeSha256 === true || expectedDigest !== null || options.requireChecksumPin === true;

  let actualSha256: string | null = null;
  let checksumVerified: boolean | null = null;

  if (options.requireChecksumPin && expectedDigest === null) {
    return makeFailure(
      `No pinned SHA-256 checksum found for astra-wasm-host ${parsed.version} (${platform}-${arch}).`,
      {
        found: true,
        binaryPath: chosen.path,
        source: chosen.source,
        version: parsed.version,
        parsedVersion: parsed,
        wasi02Supported: parsed.wasi02Supported,
        wasi03Supported: parsed.wasi03Supported,
        supportedTargets,
        checksumVerified: false,
      },
    );
  }

  if (expectedDigest !== null) {
    const verified = await verifyBinarySha256(chosen.path, expectedDigest, {
      ...(options.hashFile ? { hashFile: options.hashFile } : {}),
    });
    actualSha256 = verified.actualSha256;
    checksumVerified = verified.ok;
    if (!verified.ok) {
      return makeFailure(verified.reason ?? "astra-wasm-host binary SHA-256 verification failed.", {
        found: true,
        binaryPath: chosen.path,
        source: chosen.source,
        version: parsed.version,
        parsedVersion: parsed,
        wasi02Supported: parsed.wasi02Supported,
        wasi03Supported: parsed.wasi03Supported,
        supportedTargets,
        sha256: actualSha256,
        checksumVerified: false,
        expectedSha256: verified.expectedSha256,
      });
    }
  } else if (shouldHash) {
    const hasher = options.hashFile ?? computeBinarySha256;
    try {
      actualSha256 = (await hasher(chosen.path)).trim().toLowerCase();
    } catch (err) {
      return makeFailure(
        `Failed to compute SHA-256 digest for "${chosen.path}": ${withoutSecrets(
          err instanceof Error ? err.message : String(err),
        )}`,
        {
          found: true,
          binaryPath: chosen.path,
          source: chosen.source,
          version: parsed.version,
          parsedVersion: parsed,
          wasi02Supported: parsed.wasi02Supported,
          wasi03Supported: parsed.wasi03Supported,
          supportedTargets,
        },
      );
    }
  }

  const meetsRequirement =
    requireTarget === "wasi-0.3" ? parsed.wasi03Supported : parsed.wasi02Supported;
  if (!meetsRequirement) {
    return makeFailure(
      `astra-wasm-host ${parsed.version} at "${chosen.path}" does not support required target ${requireTarget}.`,
      {
        found: true,
        binaryPath: chosen.path,
        source: chosen.source,
        version: parsed.version,
        parsedVersion: parsed,
        wasi02Supported: parsed.wasi02Supported,
        wasi03Supported: parsed.wasi03Supported,
        supportedTargets,
        sha256: actualSha256,
        checksumVerified,
        expectedSha256: expectedDigest,
      },
    );
  }

  if (actualSha256 && options.hashFile === undefined) {
    recordAstraWasmHostBinaryDigest(chosen.path, actualSha256);
  }

  return {
    ok: true,
    found: true,
    binaryPath: chosen.path,
    source: chosen.source,
    platform,
    arch,
    version: parsed.version,
    parsedVersion: parsed,
    wasi02Supported: parsed.wasi02Supported,
    wasi03Supported: parsed.wasi03Supported,
    supportedTargets,
    sha256: actualSha256,
    checksumVerified,
    expectedSha256: expectedDigest,
    reason: null,
    checkedCandidates,
  };
}

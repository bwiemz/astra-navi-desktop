import { execFile, type ExecException } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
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
  return platform === "win32" ? win32.isAbsolute(candidate) : isAbsolute(candidate);
}

function joinForPlatform(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === "win32" ? win32.join(...parts) : join(...parts);
}

function defaultIsRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/** Builds a minimal scrubbed host env for executing `wasmtime --version` safely. */
function buildScrubbedProbeEnv(
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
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
  if (typeof tmpVal === "string" && isAbsolute(tmpVal) && !hasControlChars(tmpVal)) {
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

/** Computes a streaming lowercase 64-hex SHA-256 digest of a local binary file. */
export async function computeBinarySha256(filePath: string): Promise<string> {
  return new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: string | Buffer) => {
      hash.update(chunk);
    });
    stream.on("error", (err) => rejectHash(err));
    stream.on("end", () => resolveHash(hash.digest("hex").toLowerCase()));
  });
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

  // Priority 2: Bundled app binary
  const bundledDir = (options.bundledAppDir ?? env["ASTRA_NAVI_RESOURCES_PATH"] ?? "").trim();
  if (bundledDir && isAbsoluteForPlatform(bundledDir, platform)) {
    push(joinForPlatform(platform, bundledDir, "bin", exeName), "bundled");
    push(joinForPlatform(platform, bundledDir, "wasmtime", `${platform}-${arch}`, exeName), "bundled");
    push(joinForPlatform(platform, bundledDir, "wasmtime", exeName), "bundled");
  }

  // Priority 3: ~/.wasmtime/bin/wasmtime(.exe)
  if (homeDir && isAbsoluteForPlatform(homeDir, platform)) {
    push(joinForPlatform(platform, homeDir, ".wasmtime", "bin", exeName), "user-home");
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
  const checkFile = options.isRegularFile ?? defaultIsRegularFile;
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

  // Priority 1: Explicit configured path (fail-closed if invalid or missing)
  const explicitRaw = (options.explicitPath ?? env["ASTRA_NAVI_WASMTIME_BIN"] ?? "").trim();
  let chosen: CandidateEntry | null = null;

  if (explicitRaw) {
    checkedCandidates.push(explicitRaw);
    if (hasControlChars(explicitRaw)) {
      return makeFailure("Refused explicit Wasmtime path containing control characters.", {
        source: "explicit",
      });
    }
    if (isUncOrNetworkPath(explicitRaw)) {
      return makeFailure(`Refused Wasmtime binary on a network/UNC path ("${explicitRaw}").`, {
        source: "explicit",
      });
    }
    if (!isAbsoluteForPlatform(explicitRaw, platform)) {
      return makeFailure(
        `Configured Wasmtime path must be an absolute local path (got "${explicitRaw}").`,
        { source: "explicit" },
      );
    }
    if (!checkFile(explicitRaw)) {
      return makeFailure(`Configured Wasmtime binary was not found at "${explicitRaw}".`, {
        source: "explicit",
      });
    }
    chosen = { path: explicitRaw, source: "explicit" };
  } else {
    const candidates = buildSearchCandidates({
      platform,
      arch,
      env,
      homeDir,
      ...(options.bundledAppDir ? { bundledAppDir: options.bundledAppDir } : {}),
    });
    for (const candidate of candidates) {
      checkedCandidates.push(candidate.path);
      if (checkFile(candidate.path)) {
        chosen = candidate;
        break;
      }
    }
  }

  if (!chosen) {
    const exeName = platform === "win32" ? "wasmtime.exe" : "wasmtime";
    return makeFailure(
      `Wasmtime (${exeName}) was not found in bundled app directory, ~/.wasmtime/bin, or PATH.`,
    );
  }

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

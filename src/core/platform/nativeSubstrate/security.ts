import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, resolve, sep } from "node:path";
import { windowsSystemProgram } from "../../windowsPrograms.ts";
import type {
  BinaryPathValidationOptions,
  BinaryPathValidationResult,
  NativeBinaryVerificationOptions,
  NativeBinaryVerificationResult,
} from "./types.ts";

// ---------- Security Controls: Constant-Time Auth, Env Scrubbing, Path & Digest Verification ----------

/**
 * Constant-time equality comparison for session tokens and hex digests.
 * Compares SHA-256 digests with `crypto.timingSafeEqual` so inputs of differing lengths
 * never throw or short-circuit early.
 */
export function constantTimeTokenEqual(a: string | Buffer, b: string | Buffer): boolean {
  const bufA = typeof a === "string" ? Buffer.from(a, "utf8") : a;
  const bufB = typeof b === "string" ? Buffer.from(b, "utf8") : b;
  const digestA = createHash("sha256").update(bufA).digest();
  const digestB = createHash("sha256").update(bufB).digest();
  const digestsMatch = timingSafeEqual(digestA, digestB);
  const lengthsMatch = bufA.length === bufB.length;
  const rawMatch = lengthsMatch ? timingSafeEqual(bufA, bufB) : false;
  return digestsMatch && lengthsMatch && rawMatch;
}

/** Env keys stripped before spawning any native helper to prevent loader/dylib/interpreter injection. */
export const DANGEROUS_NATIVE_ENV_RE =
  /^(?:LD_.*|DYLD_.*|GLIBC_TUNABLES|GCONV_PATH|LOCPATH|HOSTALIASES|MALLOC_TRACE|NIS_PATH|RES_OPTIONS|NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE|PYTHON.*|PERL5OPT|RUBYOPT|BASH_ENV|ENV|ZDOTDIR|IFS|CDPATH|ASTRA_HANDS_AUTH_TOKEN)$/i;

/** Returns a cloned process environment with `LD_*`, `DYLD_*`, and loader/injection variables stripped. */
export function scrubNativeHelperEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (DANGEROUS_NATIVE_ENV_RE.test(key)) continue;
    clean[key] = value;
  }
  return clean;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const UNC_OR_DEVICE_PATH_RE = /^(?:\\\\|\/\/)/;
const WINDOWS_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;

function hasTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]/).some((segment) => segment === "..");
}

function isAbsoluteForPlatform(rawPath: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return WINDOWS_DRIVE_ABS_RE.test(rawPath);
  }
  return rawPath.startsWith("/") && isAbsolute(rawPath);
}

/**
 * Validates that a native helper binary path is strictly local, absolute, non-UNC,
 * free of traversal segments, and (when `checkDisk` is true) a non-symlink regular
 * non-world-writable file inside any configured `allowedRoots`.
 */
export function validateNativeBinaryPath(
  binaryPath: string,
  options: BinaryPathValidationOptions = {},
): BinaryPathValidationResult {
  const platform = options.platform ?? process.platform;
  const checkDisk = options.checkDisk ?? true;
  const rejectSymlinks = options.rejectSymlinks ?? true;

  const trimmed = binaryPath.trim();
  if (!trimmed) {
    return { ok: false, reason: "Native helper binary path is empty." };
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    return { ok: false, reason: "Native helper binary path contains control characters or NUL." };
  }
  if (UNC_OR_DEVICE_PATH_RE.test(trimmed)) {
    return {
      ok: false,
      reason: `Refused UNC or device path for native helper binary: "${trimmed}".`,
    };
  }
  if (!isAbsoluteForPlatform(trimmed, platform)) {
    return {
      ok: false,
      reason: `Native helper binary path must be absolute: "${trimmed}".`,
    };
  }
  if (hasTraversalSegment(trimmed)) {
    return {
      ok: false,
      reason: `Native helper binary path must not contain traversal segments: "${trimmed}".`,
    };
  }

  const normalized = platform === "win32" ? trimmed : normalize(trimmed);

  if (!checkDisk) {
    return { ok: true, resolvedPath: normalized };
  }

  let lstat: ReturnType<typeof lstatSync>;
  try {
    lstat = lstatSync(normalized);
  } catch (error) {
    return {
      ok: false,
      reason: `Native helper binary is missing or unreadable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  if (rejectSymlinks && lstat.isSymbolicLink()) {
    return {
      ok: false,
      reason: `Refused symlink native helper binary: "${normalized}".`,
    };
  }
  if (!lstat.isFile()) {
    return {
      ok: false,
      reason: `Native helper binary is not a regular file: "${normalized}".`,
    };
  }

  if (rejectSymlinks) {
    try {
      const parentStat = lstatSync(dirname(normalized));
      if (parentStat.isSymbolicLink()) {
        return {
          ok: false,
          reason: `Refused native helper binary inside symlink directory: "${dirname(normalized)}".`,
        };
      }
    } catch {
      return {
        ok: false,
        reason: `Unable to inspect parent directory for native helper binary: "${normalized}".`,
      };
    }
  }

  if (platform !== "win32") {
    if ((lstat.mode & 0o002) !== 0) {
      return {
        ok: false,
        reason: `Refused world-writable native helper binary: "${normalized}".`,
      };
    }
    if ((lstat.mode & 0o111) === 0) {
      return {
        ok: false,
        reason: `Native helper binary is not marked executable: "${normalized}".`,
      };
    }
  }

  let realTarget: string;
  try {
    realTarget = realpathSync(normalized);
  } catch {
    return {
      ok: false,
      reason: `Unable to resolve realpath for native helper binary: "${normalized}".`,
    };
  }

  if (options.allowedRoots && options.allowedRoots.length > 0) {
    let insideAllowed = false;
    for (const root of options.allowedRoots) {
      try {
        const realRoot = realpathSync(root);
        const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
        if (realTarget === realRoot || realTarget.startsWith(prefix)) {
          insideAllowed = true;
          break;
        }
      } catch {
        // ignore missing root candidate
      }
    }
    if (!insideAllowed) {
      return {
        ok: false,
        reason: `Native helper binary "${realTarget}" is outside allowed roots.`,
      };
    }
  }

  return { ok: true, resolvedPath: realTarget };
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolvePromise, rejectPromise) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      hash.update(chunk);
    });
    stream.on("error", rejectPromise);
    stream.on("end", () => {
      resolvePromise(hash.digest("hex"));
    });
  });
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export async function verifyNativeBinary(
  binaryPath: string,
  options: NativeBinaryVerificationOptions = {},
): Promise<NativeBinaryVerificationResult> {
  const pathCheck = validateNativeBinaryPath(binaryPath, options);
  if (!pathCheck.ok) return pathCheck;

  let actualSha256: string | undefined;
  if (options.expectedSha256 !== undefined) {
    const expected = options.expectedSha256.trim().toLowerCase();
    if (!SHA256_HEX_RE.test(expected)) {
      return {
        ok: false,
        reason: "Pinned expectedSha256 is malformed (must be 64 hex characters).",
      };
    }
    try {
      actualSha256 = (await computeFileSha256(pathCheck.resolvedPath)).toLowerCase();
    } catch (error) {
      return {
        ok: false,
        reason: `Failed to hash native helper binary: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (!constantTimeTokenEqual(actualSha256, expected)) {
      return {
        ok: false,
        reason: `Native helper SHA-256 mismatch (expected ${expected.slice(0, 12)}..., got ${actualSha256.slice(0, 12)}...).`,
      };
    }
  }

  let signer: string | undefined;
  if (options.verifySignature) {
    try {
      const sigRes = await options.verifySignature(pathCheck.resolvedPath);
      if (!sigRes.ok) {
        return {
          ok: false,
          reason: sigRes.reason || "Native helper code-signature verification failed.",
        };
      }
      signer = sigRes.signer;
    } catch (error) {
      return {
        ok: false,
        reason: `Native helper code-signature verifier threw: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  return {
    ok: true,
    resolvedPath: pathCheck.resolvedPath,
    ...(actualSha256 ? { sha256: actualSha256 } : {}),
    ...(signer ? { signer } : {}),
  };
}

/**
 * §3 PowerShell Base64 path-safe fallback launcher for `hands/win_hands.ps1`.
 * Never interpolates raw dynamic paths into PowerShell `'...'` strings (protecting against
 * Unicode curly quotes `\u2018`/`\u2019`, `$()`, backticks, and semicolons), and configures
 * BOM-free UTF-8 (`[System.Text.UTF8Encoding]::new($false)`) for PowerShell 5.1 stdin JSON piping.
 */
export function buildSafeWinHandsPowerShellFallbackSpec(
  scriptPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { command: string; args: string[]; encodedPathBase64: string; scriptSource: string } {
  const command = windowsSystemProgram("powershell.exe", env);
  const encodedPathBase64 = Buffer.from(scriptPath, "utf8").toString("base64");
  const scriptSource = [
    "$utf8NoBom = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::InputEncoding = $utf8NoBom",
    "[Console]::OutputEncoding = $utf8NoBom",
    `$scriptPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedPathBase64}'))`,
    "& $scriptPath -Serve",
  ].join("; ");
  const encodedCommand = Buffer.from(scriptSource, "utf16le").toString("base64");
  return {
    command,
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-EncodedCommand",
      encodedCommand,
    ],
    encodedPathBase64,
    scriptSource,
  };
}

// ---------- Cross-OS Helper Binary Discovery ----------

/** Locates the compiled Swift `darwin-hands` binary when built locally or bundled under `hands/`. */
export function resolveNativeDarwinHandsBinary(
  appRootOrHandsDir?: string,
  explicitPath?: string,
  checkExists: (path: string) => boolean = existsSync,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): string | null {
  const candidates = [
    explicitPath,
    process.env["ASTRA_NAVI_DARWIN_HANDS_BIN"],
    ...(appRootOrHandsDir
      ? [
          join(resolve(appRootOrHandsDir), "hands", "darwin-hands-native", "bin", "darwin-hands"),
          join(resolve(appRootOrHandsDir), "hands", "darwin-hands-native", ".build", "release", "darwin-hands"),
          join(resolve(appRootOrHandsDir), "hands", "darwin-hands-native", ".build", "debug", "darwin-hands"),
          join(resolve(appRootOrHandsDir), "darwin-hands-native", "bin", "darwin-hands"),
          join(resolve(appRootOrHandsDir), "darwin-hands-native", ".build", "release", "darwin-hands"),
        ]
      : []),
    ...(resourcesPath
      ? [
          join(resolve(resourcesPath), "hands", "darwin-hands-native", "bin", "darwin-hands"),
          join(resolve(resourcesPath), "hands", "darwin-hands-native", "darwin-hands"),
        ]
      : []),
  ].filter((p): p is string => typeof p === "string" && p.length > 0);
  return candidates.find((candidate) => checkExists(candidate)) ?? null;
}

export function resolveNativeHelperBinary(
  platform: "linux" | "win32" | "darwin",
  appRootOrHandsDir?: string,
  checkExists: (path: string) => boolean = existsSync,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): string | null {
  const base = resolve(appRootOrHandsDir ?? process.cwd());
  if (platform === "linux") {
    const candidates = [
      process.env["ASTRA_NAVI_LINUX_HANDS_BIN"],
      join(base, "hands", "linux-hands-native", "bin", "linux-hands"),
      join(base, "hands", "linux-hands-native", "target", "release", "linux-hands"),
      join(base, "linux-hands-native", "bin", "linux-hands"),
      join(base, "linux-hands-native", "target", "release", "linux-hands"),
      ...(resourcesPath
        ? [
            join(resolve(resourcesPath), "hands", "linux-hands-native", "bin", "linux-hands"),
            join(resolve(resourcesPath), "hands", "linux-hands-native", "target", "release", "linux-hands"),
          ]
        : []),
    ].filter((p): p is string => typeof p === "string" && p.length > 0);
    return candidates.find((c) => checkExists(c)) ?? null;
  }
  if (platform === "win32") {
    const candidates = [
      process.env["ASTRA_NAVI_WIN_HANDS_BIN"],
      join(base, "hands", "win-hands-native", "win-hands.exe"),
      join(base, "hands", "win-hands-native", "bin", "win-hands.exe"),
      join(base, "hands", "win-hands-native", "bin", "Release", "net9.0", "win-x64", "publish", "win-hands.exe"),
      join(base, "win-hands-native", "win-hands.exe"),
      join(base, "win-hands-native", "bin", "win-hands.exe"),
      ...(resourcesPath
        ? [
            join(resolve(resourcesPath), "hands", "win-hands-native", "win-hands.exe"),
            join(resolve(resourcesPath), "hands", "win-hands-native", "bin", "win-hands.exe"),
            join(
              resolve(resourcesPath),
              "hands",
              "win-hands-native",
              "bin",
              "Release",
              "net9.0",
              "win-x64",
              "publish",
              "win-hands.exe",
            ),
          ]
        : []),
    ].filter((p): p is string => typeof p === "string" && p.length > 0);
    return candidates.find((c) => checkExists(c)) ?? null;
  }
  return resolveNativeDarwinHandsBinary(base, undefined, checkExists, resourcesPath);
}

/**
 * Safe discovery and probing of Microsoft's Windows On-Device Registry (`odr.exe`).
 *
 * Security invariants:
 * - Uses `execFile` ONLY (`shell: false`, `windowsHide: true`) — zero shell interpolation.
 * - Never starts a bare `"odr.exe"` or `"powershell.exe"` from CWD or untrusted PATH:
 *   resolves `odr.exe` strictly under checked local `%SystemRoot%\System32\odr.exe` or checked
 *   local `%LOCALAPPDATA%\Microsoft\WindowsApps\odr.exe`, and starts PowerShell only via
 *   `windowsSystemProgram("powershell.exe", env)` with UTF-16LE Base64 `-EncodedCommand`.
 * - On non-Windows hosts (`linux`, `darwin`), returns an honest unavailable status immediately
 *   with zero subprocesses spawned.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { win32 as win32Path } from "node:path";
import {
  ODR_SETTINGS_URI,
  type OdrAvailabilityStatus,
} from "../../shared/windowsAgentPlatform.ts";
import { isNetworkPath } from "../pathIdentity.ts";
import {
  windowsEnvValue,
  windowsSystemProgram,
  windowsSystemRoot,
} from "../windowsPrograms.ts";

export interface OdrExecResult {
  stdout: string;
  stderr: string;
}

export type OdrExecFn = (
  program: string,
  args: readonly string[],
  options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<OdrExecResult>;

export interface OdrDiscoveryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
  exec?: OdrExecFn;
  /** Optional explicit verified local absolute path to `odr.exe` (tests / custom Insider builds). */
  odrPathOverride?: string;
  /** Skip the optional MSIX package identity PowerShell probe (defaults to false on win32). */
  skipMsixProbe?: boolean;
}

const DEFAULT_ODR_TIMEOUT_MS = 6_000;
const MAX_ODR_BUFFER_BYTES = 2 * 1024 * 1024;

export function defaultOdrExec(
  program: string,
  args: readonly string[],
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<OdrExecResult> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      program,
      args,
      {
        timeout: options.timeoutMs ?? DEFAULT_ODR_TIMEOUT_MS,
        encoding: "utf8",
        maxBuffer: MAX_ODR_BUFFER_BYTES,
        windowsHide: true,
        ...(options.env ? { env: options.env } : {}),
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr?.trim() || stdout?.trim() || error.message;
          rejectRun(new Error(detail));
          return;
        }
        resolveRun({ stdout, stderr });
      },
    );
  });
}

function checkedLocalWindowsDir(raw: string | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (
    !/^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.includes("\0") ||
    trimmed.split(/[\\/]/).includes("..") ||
    isNetworkPath(trimmed, "win32")
  ) {
    return null;
  }
  return win32Path.normalize(trimmed);
}

/**
 * Validates an explicit `odr.exe` path override: must be a local-drive absolute `.exe` path
 * named `odr.exe`, with no NUL bytes, no `..` traversal, and never a UNC/network path.
 */
export function validateOdrOverridePath(raw: string): string | null {
  const trimmed = raw.trim();
  if (
    !/^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.includes("\0") ||
    trimmed.split(/[\\/]/).includes("..") ||
    isNetworkPath(trimmed, "win32")
  ) {
    return null;
  }
  const normalized = win32Path.normalize(trimmed);
  if (win32Path.basename(normalized).toLowerCase() !== "odr.exe") {
    return null;
  }
  return normalized;
}

/**
 * Resolves Microsoft's Windows On-Device Registry CLI (`odr.exe`) strictly from trusted local
 * Windows directories (`%SystemRoot%\System32\odr.exe`, `%LOCALAPPDATA%\Microsoft\WindowsApps\odr.exe`),
 * or a validated explicit override. Never looks up bare `"odr.exe"` from CWD or arbitrary PATH.
 */
export function resolveOdrExecutablePath(options: OdrDiscoveryOptions = {}): string | null {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") return null;

  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;

  if (options.odrPathOverride) {
    const validated = validateOdrOverridePath(options.odrPathOverride);
    if (validated && exists(validated)) return validated;
    return null;
  }

  // 1. %SystemRoot%\System32\odr.exe (fails closed on UNC/invalid SystemRoot)
  try {
    const sysRoot = windowsSystemRoot(env);
    const system32Odr = win32Path.join(sysRoot, "System32", "odr.exe");
    if (exists(system32Odr)) return system32Odr;
  } catch {
    // Invalid SystemRoot — do not trust System32; continue only to checked LocalAppData below.
  }

  // 2. %LOCALAPPDATA%\Microsoft\WindowsApps\odr.exe (Windows App Execution Alias)
  const localAppData = checkedLocalWindowsDir(windowsEnvValue(env, "LOCALAPPDATA"));
  if (localAppData) {
    const appsOdr = win32Path.join(localAppData, "Microsoft", "WindowsApps", "odr.exe");
    if (exists(appsOdr)) return appsOdr;
  }

  return null;
}

/**
 * Detects Microsoft's real Windows 11 ODR error text when Experimental Agentic Features are off
 * (for example: `Fatal: No symbol result found with name "app-agents"` or `feature disabled`).
 */
export function isOdrFeatureDisabledError(message: string): boolean {
  return (
    /no symbol result found with name\s*["']?app-agents["']?/i.test(message) ||
    /\bfeature\s+(?:is\s+)?disabled\b/i.test(message) ||
    /\bexperimental\s+agentic\s+features?\b.*\b(?:off|disabled|not enabled)\b/i.test(message) ||
    /\bon-device\s+(?:agent\s+)?registry\b.*\b(?:disabled|unavailable|not enabled)\b/i.test(message)
  );
}

/**
 * Detects whether an `odr.exe` error indicates that a subcommand spelling (such as `odr mcp list`
 * vs `odr list`) is not recognized by the installed preview build.
 */
export function isOdrUnknownSubcommandError(message: string): boolean {
  return /\b(?:unknown|unrecognized|invalid)\s+(?:command|subcommand|verb)\b/i.test(message);
}

/**
 * Runs `odr.exe mcp list` via `execFile`, falling back to `odr.exe list` only when the installed
 * preview build rejects the `mcp list` subcommand syntax.
 */
export async function runOdrListRaw(
  odrPath: string,
  exec: OdrExecFn = defaultOdrExec,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; commandUsed: readonly string[] }> {
  try {
    const res = await exec(odrPath, ["mcp", "list"], options);
    return { stdout: res.stdout, commandUsed: ["mcp", "list"] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (isOdrFeatureDisabledError(message)) {
      throw err;
    }
    // Older Windows Insider builds exposed top-level `odr.exe list`.
    if (isOdrUnknownSubcommandError(message) || /usage:\s*odr/i.test(message)) {
      const fallback = await exec(odrPath, ["list"], options);
      return { stdout: fallback.stdout, commandUsed: ["list"] };
    }
    // Try `odr.exe list` once if `mcp list` returned non-JSON help/error text.
    try {
      const fallback = await exec(odrPath, ["list"], options);
      return { stdout: fallback.stdout, commandUsed: ["list"] };
    } catch {
      throw err;
    }
  }
}

/**
 * Safely checks whether the current Windows process has MSIX package identity (required by
 * Windows for `com.microsoft.windows.ai.mcpServer` `AppxManifest.xml` auto-registration).
 * Uses `windowsSystemProgram("powershell.exe", env)` with UTF-16LE Base64 `-EncodedCommand`
 * and BOM-free UTF-8 output; fails safely to `packagedMsix: false` on unpackaged builds or errors.
 */
export async function probeMsixPackageIdentity(
  options: Pick<OdrDiscoveryOptions, "platform" | "env" | "exec"> = {},
): Promise<{ packagedMsix: boolean; packageFamilyName: string | null }> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { packagedMsix: false, packageFamilyName: null };
  }
  const env = options.env ?? process.env;
  const exec = options.exec ?? defaultOdrExec;
  let powershell: string;
  try {
    powershell = windowsSystemProgram("powershell.exe", env);
  } catch {
    return { packagedMsix: false, packageFamilyName: null };
  }

  const script = [
    "Set-StrictMode -Version Latest",
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "using System.Text;",
    "public static class AstraMsixProbe {",
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]',
    "  public static extern int GetCurrentPackageFamilyName(ref uint packageFamilyNameLength, StringBuilder packageFamilyName);",
    "}",
    "'@",
    "$len = [uint32]0",
    "$rc = [AstraMsixProbe]::GetCurrentPackageFamilyName([ref]$len, $null)",
    "if ($rc -eq 122 -and $len -gt 0) {",
    "  $sb = [System.Text.StringBuilder]::new([int]$len)",
    "  $rc2 = [AstraMsixProbe]::GetCurrentPackageFamilyName([ref]$len, $sb)",
    "  if ($rc2 -eq 0) {",
    "    Write-Output (ConvertTo-Json @{ packaged = $true; family = $sb.ToString() } -Compress)",
    "    exit 0",
    "  }",
    "}",
    "Write-Output '{\"packaged\":false,\"family\":null}'",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");

  try {
    const { stdout } = await exec(
      powershell,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { timeoutMs: 5_000, env },
    );
    const parsed = JSON.parse(stdout.trim()) as { packaged?: unknown; family?: unknown };
    return {
      packagedMsix: parsed.packaged === true,
      packageFamilyName:
        typeof parsed.family === "string" && parsed.family.trim().length > 0
          ? parsed.family.trim()
          : null,
    };
  } catch {
    return { packagedMsix: false, packageFamilyName: null };
  }
}

/**
 * Probes Windows On-Device Registry (`odr.exe`) availability, version, Experimental Agentic
 * Features readiness, and MSIX package identity status without shell interpolation.
 */
export async function probeWindowsOdr(
  options: OdrDiscoveryOptions = {},
): Promise<OdrAvailabilityStatus> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      platform,
      available: false,
      odrPath: null,
      version: null,
      featureEnabled: false,
      packagedMsix: false,
      settingsUri: ODR_SETTINGS_URI,
      reason:
        platform === "linux"
          ? "Windows On-Device Registry (odr.exe) is Windows 11-only (Build 26220+ with Experimental agentic features). Linux uses native MCP servers and Xvfb/KWin + bwrap isolated workspaces."
          : platform === "darwin"
            ? "Windows On-Device Registry (odr.exe) is Windows 11-only (Build 26220+ with Experimental agentic features)."
            : `Windows On-Device Registry (odr.exe) is Windows 11-only (current platform: ${platform}).`,
    };
  }

  const env = options.env ?? process.env;
  const exec = options.exec ?? defaultOdrExec;
  const odrPath = resolveOdrExecutablePath(options);
  const msix = options.skipMsixProbe
    ? { packagedMsix: false, packageFamilyName: null }
    : await probeMsixPackageIdentity({ platform, env, exec });

  if (!odrPath) {
    return {
      platform,
      available: false,
      odrPath: null,
      version: null,
      featureEnabled: false,
      packagedMsix: msix.packagedMsix,
      settingsUri: ODR_SETTINGS_URI,
      reason:
        "odr.exe was not found in %SystemRoot%\\System32 or %LOCALAPPDATA%\\Microsoft\\WindowsApps. Windows On-Device Registry requires Windows 11 Build 26220.7262+ with Experimental agentic features enabled in Windows Settings -> System -> AI components.",
    };
  }

  let version: string | null = null;
  try {
    const ver = await exec(odrPath, ["--version"], { timeoutMs: 4_000, env });
    const firstLine = ver.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    if (firstLine) version = firstLine.slice(0, 80);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isOdrFeatureDisabledError(msg)) {
      return {
        platform,
        available: true,
        odrPath,
        version: null,
        featureEnabled: false,
        packagedMsix: msix.packagedMsix,
        settingsUri: ODR_SETTINGS_URI,
        reason:
          "odr.exe is installed, but Windows Experimental agentic features are disabled. Enable them in Windows Settings -> System -> AI components (ms-settings:ai).",
      };
    }
  }

  try {
    await runOdrListRaw(odrPath, exec, { timeoutMs: 5_000, env });
    return {
      platform,
      available: true,
      odrPath,
      version,
      featureEnabled: true,
      packagedMsix: msix.packagedMsix,
      settingsUri: ODR_SETTINGS_URI,
      reason: msix.packagedMsix
        ? `Windows On-Device Registry (odr.exe${version ? ` ${version}` : ""}) is ready with MSIX package identity (${msix.packageFamilyName ?? "packaged"}).`
        : `Windows On-Device Registry (odr.exe${version ? ` ${version}` : ""}) is ready. Running unpackaged (non-MSIX): CLI manifest registration is supported, while AppxManifest com.microsoft.windows.ai.mcpServer auto-registration requires an MSIX package.`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isOdrFeatureDisabledError(msg)) {
      return {
        platform,
        available: true,
        odrPath,
        version,
        featureEnabled: false,
        packagedMsix: msix.packagedMsix,
        settingsUri: ODR_SETTINGS_URI,
        reason:
          "odr.exe is present, but Windows Experimental agentic features are off (reported app-agents feature disabled). Enable them in Windows Settings -> System -> AI components (ms-settings:ai).",
      };
    }
    return {
      platform,
      available: true,
      odrPath,
      version,
      featureEnabled: false,
      packagedMsix: msix.packagedMsix,
      settingsUri: ODR_SETTINGS_URI,
      reason: `odr.exe probe failed: ${msg.slice(0, 240)}`,
    };
  }
}

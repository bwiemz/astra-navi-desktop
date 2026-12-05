import { execFile } from "node:child_process";
import { cp } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { windowsSystemProgram } from "../windowsPrograms.ts";

/** Win32 IOCTL control code for ReFS zero-copy block cloning (`FSCTL_DUPLICATE_EXTENTS_TO_FILE`). */
export const FSCTL_DUPLICATE_EXTENTS_TO_FILE = 0x00098344 as const;
/** Logical copy-on-write clone flag name used in Astra's cross-platform staging contract. */
export const COPYFILE_CLONE_FLAG = "COPYFILE_CLONE" as const;

export interface WinSandboxExecResult {
  stdout: string;
  stderr: string;
}

export type WinSandboxExecFn = (
  program: string,
  args: readonly string[],
  options?: { cwd?: string; timeoutMs?: number },
) => Promise<WinSandboxExecResult>;

export interface WindowsVolumeFsInfo {
  driveLetter: string;
  volumePath: string;
  fileSystem: string;
  isReFS: boolean;
  isDevDrive: boolean;
  supportsBlockCloning: boolean;
  clusterSizeBytes?: number;
}

export interface RefsCloneHelperContract {
  ioctl: "FSCTL_DUPLICATE_EXTENTS_TO_FILE";
  ioctlCode: typeof FSCTL_DUPLICATE_EXTENTS_TO_FILE;
  copyFlag: typeof COPYFILE_CLONE_FLAG;
  sourceDir: string;
  destDir: string;
  volume: WindowsVolumeFsInfo;
  program: string;
  args: string[];
}

export interface VssShadowContract {
  volumePath: string;
  program: string;
  args: string[];
  script: string;
}

export interface RefsStagingResult {
  ok: boolean;
  method: "refs-block-clone" | "standard-copy";
  volume: WindowsVolumeFsInfo | null;
  fallbackReason?: string;
}

function defaultWinExec(
  program: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs?: number } = {},
): Promise<WinSandboxExecResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      program,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 8000,
        encoding: "utf8",
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout, stderr });
          return;
        }
        reject(error);
      },
    );
  });
}

/** Extracts an uppercase single Windows drive letter (`A`–`Z`) from paths like `D:\dev` or `\\?\D:\dev`. */
export function extractWindowsDriveLetter(targetPath: string): string | null {
  const trimmed = targetPath.trim();
  const match = /^(?:\\\\[?.]\\)?([A-Za-z]):(?:[\\/]|$)/.exec(trimmed);
  return match?.[1] ? match[1].toUpperCase() : null;
}

/**
 * Builds a fixed-arg `fsutil` probe command to inspect Windows volume filesystem capabilities,
 * with Windows' own fsutil.exe by full path (throws, saying why, when `SystemRoot` in `env` is
 * not a local folder; see windowsPrograms.ts).
 */
export function buildWindowsVolumeProbeSpec(
  targetPath: string,
  env: NodeJS.ProcessEnv = process.env,
): { driveLetter: string; volumePath: string; program: string; args: string[] } | null {
  const driveLetter = extractWindowsDriveLetter(targetPath);
  if (!driveLetter || !/^[A-Z]$/.test(driveLetter)) return null;
  const volumePath = `${driveLetter}:\\`;
  return {
    driveLetter,
    volumePath,
    program: windowsSystemProgram("fsutil.exe", env),
    args: ["fsinfo", "volumeinfo", volumePath],
  };
}

/**
 * Parses either `fsutil fsinfo volumeinfo <drive>:\` text output or PowerShell `Get-Volume` JSON
 * into a normalized `WindowsVolumeFsInfo` descriptor detecting ReFS / Dev Drive block cloning.
 */
export function parseWindowsVolumeInfo(
  rawOutput: string,
  fallbackDriveLetter?: string,
): WindowsVolumeFsInfo | null {
  const trimmed = rawOutput.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      const rawDrive =
        typeof parsed["DriveLetter"] === "string"
          ? parsed["DriveLetter"].trim().toUpperCase()
          : (fallbackDriveLetter?.toUpperCase() ?? "");
      if (!/^[A-Z]$/.test(rawDrive)) return null;
      const fsName =
        typeof parsed["FileSystemType"] === "string"
          ? parsed["FileSystemType"].trim()
          : typeof parsed["FileSystem"] === "string"
            ? parsed["FileSystem"].trim()
            : "";
      if (!fsName) return null;
      const isReFS = fsName.toLowerCase() === "refs";
      const isDevDrive =
        parsed["IsDevDrive"] === true ||
        parsed["DevDrive"] === true ||
        (typeof parsed["FileSystemLabel"] === "string" &&
          /\bdev\s*drive\b/i.test(parsed["FileSystemLabel"]));
      const supportsBlockCloning =
        typeof parsed["SupportsBlockCloning"] === "boolean"
          ? parsed["SupportsBlockCloning"]
          : isReFS;
      const clusterSize =
        typeof parsed["AllocationUnitSize"] === "number" &&
        Number.isFinite(parsed["AllocationUnitSize"]) &&
        parsed["AllocationUnitSize"] > 0
          ? parsed["AllocationUnitSize"]
          : undefined;
      return {
        driveLetter: rawDrive,
        volumePath: `${rawDrive}:\\`,
        fileSystem: fsName,
        isReFS,
        isDevDrive,
        supportsBlockCloning,
        ...(clusterSize !== undefined ? { clusterSizeBytes: clusterSize } : {}),
      };
    } catch {
      return null;
    }
  }

  const fsMatch = /File System Name\s*:\s*([A-Za-z0-9_-]+)/i.exec(trimmed);
  if (!fsMatch?.[1]) return null;
  const driveLetter = (fallbackDriveLetter ?? "").trim().toUpperCase();
  if (!/^[A-Z]$/.test(driveLetter)) return null;
  const fileSystem = fsMatch[1].trim();
  const isReFS = fileSystem.toLowerCase() === "refs";
  const isDevDrive =
    /\bdev\s*drive\b/i.test(trimmed) || /Developer Volume/i.test(trimmed);
  const supportsBlockCloning =
    isReFS || /Supports Block Cloning|Block\s*Cloning/i.test(trimmed);
  const clusterMatch = /Bytes Per Cluster\s*:\s*(\d+)/i.exec(trimmed);
  const clusterSizeBytes = clusterMatch?.[1] ? Number(clusterMatch[1]) : undefined;
  return {
    driveLetter,
    volumePath: `${driveLetter}:\\`,
    fileSystem,
    isReFS,
    isDevDrive,
    supportsBlockCloning,
    ...(clusterSizeBytes !== undefined && Number.isFinite(clusterSizeBytes) && clusterSizeBytes > 0
      ? { clusterSizeBytes }
      : {}),
  };
}

/**
 * Detects whether a Windows path resides on a ReFS / Dev Drive volume supporting
 * zero-copy block cloning. Returns `null` on non-Windows platforms or when detection fails,
 * among them when Windows' own fsutil.exe cannot be named from `SystemRoot` (then nothing is
 * started).
 */
export async function detectWindowsRefsVolume(
  targetPath: string,
  exec: WinSandboxExecFn = defaultWinExec,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<WindowsVolumeFsInfo | null> {
  if (platform !== "win32") return null;
  try {
    const probe = buildWindowsVolumeProbeSpec(targetPath, env);
    if (!probe) return null;
    const { stdout } = await exec(probe.program, probe.args, { timeoutMs: 3000 });
    const parsed = parseWindowsVolumeInfo(stdout, probe.driveLetter);
    if (!parsed) return null;
    // Also query `fsutil devdrv query <drive>:` best-effort to flag Windows 11 Dev Drives explicitly.
    if (parsed.isReFS && !parsed.isDevDrive) {
      const devOut = await exec(probe.program, ["devdrv", "query", `${probe.driveLetter}:`], {
        timeoutMs: 2000,
      }).catch(() => null);
      if (devOut && /is a developer volume|dev\s*drive/i.test(devOut.stdout)) {
        return { ...parsed, isDevDrive: true, supportsBlockCloning: true };
      }
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Generates a self-contained PowerShell + Win32 P/Invoke script implementing the
 * ReFS zero-copy block-cloning contract (`FSCTL_DUPLICATE_EXTENTS_TO_FILE` / `COPYFILE_CLONE`)
 * with automatic per-file standard copy fallback for tiny/unaligned files or unsupported extents.
 *
 * Paths are UTF-8 Base64-encoded so arbitrary characters (including Unicode curly single quotes
 * `\u2018`/`\u2019`/`\u201A`/`\u201B` that PowerShell treats as string delimiters, ASCII quotes,
 * semicolons, backticks, or `$()` expressions) never enter PowerShell syntax.
 */
export function buildRefsBlockCloneScript(sourceDir: string, destDir: string): string {
  const srcB64 = Buffer.from(sourceDir, "utf8").toString("base64");
  const dstB64 = Buffer.from(destDir, "utf8").toString("base64");
  return [
    "Set-StrictMode -Version Latest",
    '$ErrorActionPreference = "Stop"',
    "Add-Type @'",
    "using System;",
    "using System.IO;",
    "using System.Runtime.InteropServices;",
    "using Microsoft.Win32.SafeHandles;",
    "public static class RefsBlockCloneNative {",
    "  public const uint FSCTL_DUPLICATE_EXTENTS_TO_FILE = 0x00098344;",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct DUPLICATE_EXTENTS_DATA {",
    "    public IntPtr FileHandle;",
    "    public long SourceFileOffset;",
    "    public long TargetFileOffset;",
    "    public long ByteCount;",
    "  }",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern bool DeviceIoControl(SafeFileHandle hDevice, uint dwIoControlCode, ref DUPLICATE_EXTENTS_DATA lpInBuffer, uint nInBufferSize, IntPtr lpOutBuffer, uint nOutBufferSize, out uint lpBytesReturned, IntPtr lpOverlapped);",
    "  public static bool TryCloneFile(string srcPath, string dstPath, long clusterBytes) {",
    "    using (var src = new FileStream(srcPath, FileMode.Open, FileAccess.Read, FileShare.Read))",
    "    using (var dst = new FileStream(dstPath, FileMode.Create, FileAccess.ReadWrite, FileShare.None)) {",
    "      long len = src.Length;",
    "      if (len <= 0) return true;",
    "      dst.SetLength(len);",
    "      long aligned = ((len + clusterBytes - 1) / clusterBytes) * clusterBytes;",
    "      var data = new DUPLICATE_EXTENTS_DATA {",
    "        FileHandle = src.SafeFileHandle.DangerousGetHandle(),",
    "        SourceFileOffset = 0,",
    "        TargetFileOffset = 0,",
    "        ByteCount = aligned,",
    "      };",
    "      uint returned;",
    "      bool ok = DeviceIoControl(dst.SafeFileHandle, FSCTL_DUPLICATE_EXTENTS_TO_FILE, ref data, (uint)Marshal.SizeOf(typeof(DUPLICATE_EXTENTS_DATA)), IntPtr.Zero, 0, out returned, IntPtr.Zero);",
    "      if (ok) return true;",
    "      src.Position = 0; dst.Position = 0; dst.SetLength(0); src.CopyTo(dst);",
    "      return false;",
    "    }",
    "  }",
    "}",
    "'@",
    `$srcRoot = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${srcB64}'))`,
    `$dstRoot = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${dstB64}'))`,
    "$clusterBytes = 65536",
    "New-Item -ItemType Directory -Force -Path $dstRoot | Out-Null",
    "$cloned = 0; $copied = 0",
    "Get-ChildItem -LiteralPath $srcRoot -Recurse -Force | ForEach-Object {",
    "  if ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) { return }",
    "  $rel = $_.FullName.Substring($srcRoot.Length).TrimStart('\\','/')",
    "  $target = Join-Path $dstRoot $rel",
    "  if ($_.PSIsContainer) {",
    "    New-Item -ItemType Directory -Force -Path $target | Out-Null",
    "  } else {",
    "    $parent = Split-Path -Parent $target",
    "    if ($parent) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }",
    "    if ([RefsBlockCloneNative]::TryCloneFile($_.FullName, $target, $clusterBytes)) { $cloned++ } else { $copied++ }",
    "  }",
    "}",
    'Write-Output ("COPYFILE_CLONE cloned=" + $cloned + " copied=" + $copied)',
  ].join("\n");
}

/**
 * Builds the fixed-arg ReFS CoW block-cloning helper contract (`FSCTL_DUPLICATE_EXTENTS_TO_FILE` /
 * `COPYFILE_CLONE`) using UTF-16LE `-EncodedCommand` so arbitrary paths never suffer shell parsing bugs.
 * Its program is Windows' own PowerShell by full path; throws, saying why, when `SystemRoot` in
 * `env` is not a local folder (see windowsPrograms.ts).
 */
export function buildRefsCloneContract(
  sourceDir: string,
  destDir: string,
  volume: WindowsVolumeFsInfo,
  env: NodeJS.ProcessEnv = process.env,
): RefsCloneHelperContract {
  const script = buildRefsBlockCloneScript(sourceDir, destDir);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return {
    ioctl: "FSCTL_DUPLICATE_EXTENTS_TO_FILE",
    ioctlCode: FSCTL_DUPLICATE_EXTENTS_TO_FILE,
    copyFlag: COPYFILE_CLONE_FLAG,
    sourceDir,
    destDir,
    volume,
    program: windowsSystemProgram("powershell.exe", env),
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
  };
}

/**
 * Builds a fixed-arg Windows Volume Shadow Copy (VSS) creation contract using UTF-8
 * Base64-encoded volume paths and `-EncodedCommand` UTF-16LE so arbitrary paths/quotes
 * never enter PowerShell syntax. Its program is Windows' own PowerShell by full path; throws,
 * saying why, when `SystemRoot` in `env` is not a local folder (see windowsPrograms.ts).
 */
export function buildVssShadowCreateContract(
  targetPath: string,
  env: NodeJS.ProcessEnv = process.env,
): VssShadowContract {
  const drive = extractWindowsDriveLetter(targetPath) ?? "C";
  const volumePath = `${drive}:\\`;
  const volB64 = Buffer.from(volumePath, "utf8").toString("base64");
  const script = [
    "Set-StrictMode -Version Latest",
    '$ErrorActionPreference = "Stop"',
    `$vol = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${volB64}'))`,
    '$res = ([WMIClass]"root\\cimv2:Win32_ShadowCopy").Create($vol, "ClientAccessible")',
    "if ($res.ReturnValue -ne 0) { throw ('VSS Create failed with code ' + $res.ReturnValue) }",
    "Write-Output $res.ShadowID",
  ].join("\n");
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return {
    volumePath,
    program: windowsSystemProgram("powershell.exe", env),
    args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
    script,
  };
}

/**
 * Stages a directory using Windows ReFS / Dev Drive zero-copy block cloning when source and
 * destination reside on the same ReFS volume, with transparent fallback to standard copy
 * on NTFS, cross-volume Windows targets, Linux, and macOS.
 */
export async function stageWindowsSandboxDirectory(options: {
  sourceDir: string;
  destDir: string;
  exec?: WinSandboxExecFn;
  platform?: NodeJS.Platform;
  fallbackCopy?: (sourceDir: string, destDir: string) => Promise<void>;
  /** Where `SystemRoot` is read from, for Windows' own fsutil and PowerShell. */
  env?: NodeJS.ProcessEnv;
}): Promise<RefsStagingResult> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exec = options.exec ?? defaultWinExec;
  const doFallbackCopy =
    options.fallbackCopy ??
    (async (src, dst) => {
      await cp(src, dst, { recursive: true, dereference: false });
    });

  if (platform !== "win32") {
    await doFallbackCopy(options.sourceDir, options.destDir);
    return {
      ok: true,
      method: "standard-copy",
      volume: null,
      fallbackReason: `Platform "${platform}" does not use Windows ReFS block cloning.`,
    };
  }

  const volume = await detectWindowsRefsVolume(options.sourceDir, exec, platform, env);
  const srcDrive = extractWindowsDriveLetter(options.sourceDir);
  const dstDrive = extractWindowsDriveLetter(options.destDir);
  if (!volume || !volume.isReFS || !volume.supportsBlockCloning) {
    await doFallbackCopy(options.sourceDir, options.destDir);
    return {
      ok: true,
      method: "standard-copy",
      volume,
      fallbackReason: volume
        ? `Volume ${volume.volumePath} is ${volume.fileSystem} (not ReFS/Dev Drive).`
        : "Unable to confirm Windows ReFS volume capabilities.",
    };
  }

  if (!srcDrive || !dstDrive || srcDrive !== dstDrive) {
    await doFallbackCopy(options.sourceDir, options.destDir);
    return {
      ok: true,
      method: "standard-copy",
      volume,
      fallbackReason: `Cross-volume staging (${srcDrive ?? "?"}: -> ${dstDrive ?? "?"}:) cannot use same-volume FSCTL_DUPLICATE_EXTENTS_TO_FILE.`,
    };
  }

  try {
    const contract = buildRefsCloneContract(options.sourceDir, options.destDir, volume, env);
    await exec(contract.program, contract.args, { timeoutMs: 15_000 });
    return {
      ok: true,
      method: "refs-block-clone",
      volume,
    };
  } catch (err) {
    await doFallbackCopy(options.sourceDir, options.destDir);
    return {
      ok: true,
      method: "standard-copy",
      volume,
      fallbackReason: `ReFS block-clone helper failed (${err instanceof Error ? err.message : String(err)}); fell back to standard copy.`,
    };
  }
}

export interface WindowsSandboxOptions {
  /** Absolute Windows host path (e.g. `C:\Users\brandon\Projects\AI Chan`) mapped into the Sandbox. */
  repoPath: string;
  /** Keep host files immutable by default so integration tests cannot write outside Sandbox RAM. */
  readOnly?: boolean;
  /** Sandbox RAM budget in MB (clamped safely to [2048, 32768]). */
  memoryMb?: number;
  /** Optional command executed automatically inside the Sandbox once logged in. */
  logonCommand?: string;
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function isAbsoluteHostPath(target: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(target) || isAbsolute(target);
}

/**
 * Generates a locked-down Windows Sandbox (`.wsb`) configuration file for offline testing
 * Win32/UIA/WGC/SendInput integrations with networking, mic, and clipboard disabled.
 */
export function generateWindowsSandboxConfig(options: WindowsSandboxOptions): string {
  const repoPath = options.repoPath.trim();
  if (!repoPath || !isAbsoluteHostPath(repoPath)) {
    throw new Error(`Windows Sandbox requires an absolute repoPath (got "${options.repoPath}").`);
  }
  const readOnly = options.readOnly ?? true;
  const memoryMb = Math.min(32_768, Math.max(2048, Math.round(options.memoryMb ?? 4096)));
  const sandboxFolder = "C:\\Users\\WDAGUtilityAccount\\Desktop\\ai-chan";
  const defaultCommand = `powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${sandboxFolder}\\scripts\\test-windows-sandbox.ps1" -Mode secondary-desktop`;
  const logonCommand = (options.logonCommand ?? defaultCommand).trim();

  return [
    "<Configuration>",
    "  <VGpu>Enable</VGpu>",
    "  <Networking>Disable</Networking>",
    "  <AudioInput>Disable</AudioInput>",
    "  <VideoInput>Disable</VideoInput>",
    "  <ProtectedClient>Enable</ProtectedClient>",
    "  <PrinterRedirection>Disable</PrinterRedirection>",
    "  <ClipboardRedirection>Disable</ClipboardRedirection>",
    `  <MemoryInMB>${memoryMb}</MemoryInMB>`,
    "  <MappedFolders>",
    "    <MappedFolder>",
    `      <HostFolder>${escapeXml(repoPath)}</HostFolder>`,
    `      <SandboxFolder>${escapeXml(sandboxFolder)}</SandboxFolder>`,
    `      <ReadOnly>${readOnly ? "true" : "false"}</ReadOnly>`,
    "    </MappedFolder>",
    "  </MappedFolders>",
    "  <LogonCommand>",
    `    <Command>${escapeXml(logonCommand)}</Command>`,
    "  </LogonCommand>",
    "</Configuration>",
    "",
  ].join("\n");
}

export interface SecondaryDesktopOptions {
  desktopName?: string;
  testCommand: string;
}

/**
 * Generates a self-cleaning PowerShell + Win32 `CreateDesktop` harness that executes UIA/SendInput
 * smoke tests on a private hidden Windows desktop, always restoring the caller's thread desktop
 * and closing the handle in `finally`.
 */
export function generateSecondaryDesktopScript(options: SecondaryDesktopOptions): string {
  const name = (options.desktopName ?? "AiChanTestDesktop").replace(/[^A-Za-z0-9_-]/g, "");
  if (!name) throw new Error("Secondary desktop name must contain alphanumeric characters.");
  const command = options.testCommand.trim();
  if (!command) throw new Error("Secondary desktop harness requires a testCommand.");

  return [
    "Set-StrictMode -Version Latest",
    '$ErrorActionPreference = "Stop"',
    "Add-Type @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class SecondaryDesktopNative {",
    '  [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]',
    "  public static extern IntPtr CreateDesktop(string lpszDesktop, IntPtr lpszDevice, IntPtr pDevmode, uint dwFlags, uint dwDesiredAccess, IntPtr lpsa);",
    '  [DllImport("user32.dll", SetLastError = true)]',
    "  public static extern IntPtr GetThreadDesktop(uint dwThreadId);",
    '  [DllImport("user32.dll", SetLastError = true)]',
    "  public static extern bool SetThreadDesktop(IntPtr hDesktop);",
    '  [DllImport("user32.dll", SetLastError = true)]',
    "  public static extern bool CloseDesktop(IntPtr hDesktop);",
    '  [DllImport("kernel32.dll")]',
    "  public static extern uint GetCurrentThreadId();",
    "}",
    "'@",
    "$originalDesktop = [SecondaryDesktopNative]::GetThreadDesktop([SecondaryDesktopNative]::GetCurrentThreadId())",
    `$desktop = [SecondaryDesktopNative]::CreateDesktop("${name}", [IntPtr]::Zero, [IntPtr]::Zero, 0, 0x10000000, [IntPtr]::Zero)`,
    "if ($desktop -eq [IntPtr]::Zero) { throw 'CreateDesktop failed.' }",
    "try {",
    "  if (-not [SecondaryDesktopNative]::SetThreadDesktop($desktop)) { throw 'SetThreadDesktop failed.' }",
    `  ${command}`,
    "} finally {",
    "  [void][SecondaryDesktopNative]::SetThreadDesktop($originalDesktop)",
    "  [void][SecondaryDesktopNative]::CloseDesktop($desktop)",
    "}",
    "",
  ].join("\n");
}

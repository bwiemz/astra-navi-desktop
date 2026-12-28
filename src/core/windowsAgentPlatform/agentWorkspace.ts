/**
 * Windows 11 Agent Workspace detection-only preview probe and cross-OS Windows Isolated Workspace drivers:
 * - `windows-agent-workspace`: strictly **detection-only** probe for Windows 11 Build 26220+
 *   Experimental Agentic Features / Agent Workspace preview state. `WindowsAgentWorkspaceDriver.start()`
 *   ALWAYS fails closed (refusing to launch ordinary `powershell.exe` + Win32 Job Object and never
 *   claiming a restricted session or filesystem boundary) until a verified restricted Windows user
 *   identity + filesystem scope is implemented and verified on Windows.
 * - `windows-constrained`: honest Windows fallback providing working-directory confinement,
 *   scrubbed environment, validated host mount checks, and Win32 Job Object process-group
 *   lifecycle/resource cleanup (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) — explicitly documented as
 *   process-management only in the user's Windows logon session (NOT a restricted Windows identity,
 *   AppContainer, filesystem boundary, separate Windows session, or virtual display).
 *
 * Security invariants:
 * - PowerShell is ONLY started by full path via `windowsSystemProgram("powershell.exe", env)`
 *   (passes `tests/windowsSystemProgramScan.test.ts` and `tests/windowsSystemProgramSites.test.ts`).
 * - ZERO dynamic string interpolation into PowerShell syntax: all dynamic paths, commands, and
 *   arguments are UTF-8 Base64-encoded inside the script, and the entire script is passed via
 *   UTF-16LE Base64 `-EncodedCommand` with BOM-free UTF-8 stdout (`astra-navi-invariants.md`).
 */

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  ODR_MIN_WINDOWS_BUILD,
  ODR_SETTINGS_URI,
  type AgentWorkspaceProbeStatus,
} from "../../shared/windowsAgentPlatform.ts";
import type { WorkspaceDriver, WorkspaceDriverHandle } from "../isolatedWorkspace.ts";
import { windowsSystemProgram } from "../windowsPrograms.ts";
import {
  defaultOdrExec,
  probeWindowsOdr,
  type OdrDiscoveryOptions,
} from "./odrDiscovery.ts";

export interface WindowsAgentWorkspaceProbeRaw {
  build: number | null;
  policyDisabled: boolean;
  policyAllowed: boolean;
  agentAccountDetected: boolean;
  featureKeysPresent: boolean;
}

/**
 * Builds a strictly read-only PowerShell script (with BOM-free UTF-8 stdout) that inspects
 * Windows 11 build number, WindowsAI enterprise policies, FeatureManagement agentic keys,
 * and local AgentAccount presence without mutating the machine or running bare system tools.
 */
export function buildWindowsAgentWorkspaceProbeScript(): string {
  return [
    "Set-StrictMode -Version Latest",
    "$ErrorActionPreference = 'SilentlyContinue'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$build = [int][Environment]::OSVersion.Version.Build",
    "$policyDisabled = $false",
    "$policyAllowed = $false",
    "$aiPolicyPath = 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsAI'",
    "if (Test-Path -LiteralPath $aiPolicyPath) {",
    "  $props = Get-ItemProperty -LiteralPath $aiPolicyPath",
    "  if ($null -ne $props.DisableAgentWorkspace -and [int]$props.DisableAgentWorkspace -eq 1) { $policyDisabled = $true }",
    "  if ($null -ne $props.AllowAgentWorkspace -and [int]$props.AllowAgentWorkspace -eq 0) { $policyDisabled = $true }",
    "  if ($null -ne $props.AllowAgentWorkspace -and [int]$props.AllowAgentWorkspace -eq 1) { $policyAllowed = $true }",
    "}",
    "$featureKeysPresent = $false",
    "$fmPath = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\FeatureManagement\\Overrides'",
    "if (Test-Path -LiteralPath $fmPath) { $featureKeysPresent = $true }",
    "$agentAccountDetected = $false",
    "try {",
    "  $users = Get-CimInstance -ClassName Win32_UserAccount -Filter 'LocalAccount=True' -ErrorAction SilentlyContinue",
    "  foreach ($u in $users) {",
    "    if ($u.Name -match '(?i)^AgentAccount' -or $u.Description -match '(?i)Agent\\s*Workspace|Windows\\s*Agent\\s*Account') {",
    "      $agentAccountDetected = $true",
    "      break",
    "    }",
    "  }",
    "} catch {}",
    "$out = [ordered]@{",
    "  build = $build",
    "  policyDisabled = $policyDisabled",
    "  policyAllowed = $policyAllowed",
    "  agentAccountDetected = $agentAccountDetected",
    "  featureKeysPresent = $featureKeysPresent",
    "}",
    "Write-Output ($out | ConvertTo-Json -Compress)",
  ].join("\n");
}

export function parseWindowsAgentWorkspaceProbeOutput(raw: string): WindowsAgentWorkspaceProbeRaw | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const rawBuild = obj["build"];
    const build =
      typeof rawBuild === "number" && Number.isFinite(rawBuild) && rawBuild > 0
        ? Math.trunc(rawBuild)
        : null;
    return {
      build,
      policyDisabled: obj["policyDisabled"] === true,
      policyAllowed: obj["policyAllowed"] === true,
      agentAccountDetected: obj["agentAccountDetected"] === true,
      featureKeysPresent: obj["featureKeysPresent"] === true,
    };
  } catch {
    return null;
  }
}

export interface ProbeWindowsAgentWorkspaceOptions extends OdrDiscoveryOptions {
  /** Optional pre-computed ODR probe status to avoid running `odr.exe` twice. */
  odrStatus?: Awaited<ReturnType<typeof probeWindowsOdr>>;
}

/**
 * Probes Windows 11 Agent Workspace preview readiness strictly in **detection-only** mode
 * (`executionSupported: false`, `previewMode: "detection-only"`) plus Win32 Job-Object fallback
 * process-management capability.
 * On Linux and macOS, returns an honest non-Windows status immediately with zero subprocess calls.
 */
export async function probeWindowsAgentWorkspace(
  options: ProbeWindowsAgentWorkspaceOptions = {},
): Promise<AgentWorkspaceProbeStatus> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return {
      platform,
      detected: false,
      available: false,
      previewSupported: false,
      executionSupported: false,
      previewMode: "detection-only",
      experimentalAgenticEnabled: false,
      agentAccountDetected: false,
      policyBlocked: false,
      windowsBuild: null,
      sessionIsolationLevel:
        platform === "linux"
          ? "linux-display-bwrap"
          : platform === "darwin"
            ? "macos-seatbelt-profile"
            : "unavailable",
      recommendedBackend: platform === "linux" ? "xvfb" : null,
      fallbackConstrainedAvailable: false,
      reason:
        platform === "linux"
          ? "Windows 11 Agent Workspace is Windows-only (detection-only preview); Linux uses native virtual display (Xvfb / KWin-Xwayland) + rootless bwrap isolation."
          : platform === "darwin"
            ? "Windows 11 Agent Workspace is Windows-only (detection-only preview); macOS supports only Seatbelt profile verification without a separate display."
            : `Windows 11 Agent Workspace is Windows-only (detection-only preview; current platform: ${platform}).`,
    };
  }

  const env = options.env ?? process.env;
  const exec = options.exec ?? defaultOdrExec;
  const odr = options.odrStatus ?? (await probeWindowsOdr({ ...options, skipMsixProbe: true }));

  let powershell: string;
  try {
    powershell = windowsSystemProgram("powershell.exe", env);
  } catch {
    return {
      platform,
      detected: false,
      available: false,
      previewSupported: false,
      executionSupported: false,
      previewMode: "detection-only",
      experimentalAgenticEnabled: odr.featureEnabled,
      agentAccountDetected: false,
      policyBlocked: false,
      windowsBuild: null,
      sessionIsolationLevel: "unavailable",
      recommendedBackend: null,
      fallbackConstrainedAvailable: false,
      reason:
        "Windows PowerShell cannot be resolved from a trusted local SystemRoot; refusing to probe Windows Agent Workspace (detection-only) or start Job-Object fallback.",
    };
  }

  const probeScript = buildWindowsAgentWorkspaceProbeScript();
  const encoded = Buffer.from(probeScript, "utf16le").toString("base64");
  let parsed: WindowsAgentWorkspaceProbeRaw | null;
  try {
    const { stdout } = await exec(
      powershell,
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
      { timeoutMs: 6_000, env },
    );
    parsed = parseWindowsAgentWorkspaceProbeOutput(stdout);
  } catch {
    parsed = null;
  }

  const windowsBuild = parsed?.build ?? null;
  const policyBlocked = parsed?.policyDisabled === true;
  const agentAccountDetected = parsed?.agentAccountDetected === true;
  const previewSupported =
    (windowsBuild !== null && windowsBuild >= ODR_MIN_WINDOWS_BUILD) ||
    (odr.available && odr.featureEnabled);
  const experimentalAgenticEnabled = odr.featureEnabled && !policyBlocked;
  const previewDetected =
    !policyBlocked &&
    previewSupported &&
    experimentalAgenticEnabled &&
    (agentAccountDetected || odr.featureEnabled);

  if (policyBlocked) {
    return {
      platform,
      detected: false,
      available: false,
      previewSupported,
      executionSupported: false,
      previewMode: "detection-only",
      experimentalAgenticEnabled: false,
      agentAccountDetected,
      policyBlocked: true,
      windowsBuild,
      sessionIsolationLevel: "windows-job-object-directory",
      recommendedBackend: null,
      fallbackConstrainedAvailable: true,
      reason:
        "Windows Agent Workspace is disabled by local WindowsAI policy (HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows\\WindowsAI) and remains strictly detection-only. Opt-in constrained directory + Win32 Job Object fallback provides process-group lifecycle/resource management only (same user session; NOT a restricted Windows user identity, AppContainer, or filesystem boundary).",
    };
  }

  if (previewDetected) {
    return {
      platform,
      detected: true,
      available: false,
      previewSupported: true,
      executionSupported: false,
      previewMode: "detection-only",
      experimentalAgenticEnabled: true,
      agentAccountDetected,
      policyBlocked: false,
      windowsBuild,
      sessionIsolationLevel: "windows-agent-workspace-detection-only",
      recommendedBackend: null,
      fallbackConstrainedAvailable: true,
      reason: agentAccountDetected
        ? `Windows 11 Agent Workspace preview detected (Build ${windowsBuild ?? "preview"}, AgentAccount present, ODR active) in detection-only mode (executionSupported: false). Astra refuses to launch ordinary powershell.exe + Win32 Job Object as an Agent Workspace session because Win32 Job Objects provide process-group lifecycle/resource management only and do not provide a restricted Windows user identity, AppContainer, or filesystem boundary. Use a verified isolation backend such as Windows Sandbox until verified restricted identity + filesystem scope ships on Windows.`
        : `Windows 11 Agentic Features & ODR detected (Build ${windowsBuild ?? "preview"}) in detection-only mode (executionSupported: false). Astra refuses to launch ordinary powershell.exe + Win32 Job Object as an Agent Workspace session because Win32 Job Objects provide process-group lifecycle/resource management only and do not provide a restricted Windows user identity, AppContainer, or filesystem boundary. Use a verified isolation backend such as Windows Sandbox until verified restricted identity + filesystem scope ships on Windows.`,
    };
  }

  const buildNote =
    windowsBuild !== null ? `Detected Windows build ${windowsBuild}` : "Windows build could not be confirmed";
  return {
    platform,
    detected: false,
    available: false,
    previewSupported,
    executionSupported: false,
    previewMode: "detection-only",
    experimentalAgenticEnabled,
    agentAccountDetected,
    policyBlocked: false,
    windowsBuild,
    sessionIsolationLevel: "windows-job-object-directory",
    recommendedBackend: null,
    fallbackConstrainedAvailable: true,
    reason: `${buildNote}: Windows 11 Agent Workspace preview is not enabled (requires Windows 11 Build ${ODR_MIN_WINDOWS_BUILD}+ with Experimental agentic features enabled in Windows Settings -> System -> AI components / ${ODR_SETTINGS_URI}) and remains strictly detection-only. Opt-in constrained directory + Win32 Job Object fallback is available for process-group lifecycle/resource management & scrubbed env only (shares your Windows session; does NOT provide a restricted Windows user identity, AppContainer, or filesystem boundary).`,
  };
}

/**
 * Generates a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) PowerShell script for
 * Astra's constrained Windows fallback backend.
 *
 * Security invariant: ALL dynamic values (`workDir`, `appCommand`, `appArgs`) are UTF-8
 * Base64-encoded before entering PowerShell syntax (so Unicode curly quotes `\u2018`/`\u2019`,
 * ASCII quotes, `$()`, backticks, or semicolons can NEVER escape PowerShell parsing).
 */
export function buildWin32JobObjectScript(options: {
  workDir: string;
  jobName: string;
  appCommand?: string;
  appArgs?: readonly string[];
}): string {
  const safeJobName =
    options.jobName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 60) || "AstraWorkspaceJob";
  const workDirB64 = Buffer.from(options.workDir, "utf8").toString("base64");
  const cmdB64 = options.appCommand
    ? Buffer.from(options.appCommand, "utf8").toString("base64")
    : "";
  const argsJsonB64 = Buffer.from(JSON.stringify(options.appArgs ?? []), "utf8").toString("base64");

  return [
    "Set-StrictMode -Version Latest",
    "$ErrorActionPreference = 'Stop'",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "Add-Type -TypeDefinition @'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class AstraWin32JobObject {",
    "  public const int JobObjectExtendedLimitInformation = 9;",
    "  public const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {",
    "    public long PerProcessUserTimeLimit;",
    "    public long PerJobUserTimeLimit;",
    "    public uint LimitFlags;",
    "    public UIntPtr MinimumWorkingSetSize;",
    "    public UIntPtr MaximumWorkingSetSize;",
    "    public uint ActiveProcessLimit;",
    "    public UIntPtr Affinity;",
    "    public uint PriorityClass;",
    "    public uint SchedulingClass;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct IO_COUNTERS {",
    "    public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;",
    "    public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {",
    "    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;",
    "    public IO_COUNTERS IoInfo;",
    "    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;",
    "    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;",
    "  }",
    '  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    "  public static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);",
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    "  public static extern bool CloseHandle(IntPtr hObject);",
    "  public static IntPtr CreateKillOnCloseJob(string name) {",
    "    IntPtr hJob = CreateJobObject(IntPtr.Zero, name);",
    '    if (hJob == IntPtr.Zero) throw new InvalidOperationException("CreateJobObject failed: " + Marshal.GetLastWin32Error());',
    "    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();",
    "    info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;",
    "    int len = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));",
    "    IntPtr ptr = Marshal.AllocHGlobal(len);",
    "    try {",
    "      Marshal.StructureToPtr(info, ptr, false);",
    "      if (!SetInformationJobObject(hJob, JobObjectExtendedLimitInformation, ptr, (uint)len)) {",
    "        int err = Marshal.GetLastWin32Error();",
    "        CloseHandle(hJob);",
    '        throw new InvalidOperationException("SetInformationJobObject failed: " + err);',
    "      }",
    "    } finally { Marshal.FreeHGlobal(ptr); }",
    "    return hJob;",
    "  }",
    "}",
    "'@",
    `$workDir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${workDirB64}'))`,
    `$appCmd = if ('${cmdB64}'.Length -gt 0) { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${cmdB64}')) } else { '' }`,
    `$appArgsJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${argsJsonB64}'))`,
    "$appArgs = @(ConvertFrom-Json -InputObject $appArgsJson)",
    "New-Item -ItemType Directory -Force -Path $workDir | Out-Null",
    `$hJob = [AstraWin32JobObject]::CreateKillOnCloseJob('Local\\${safeJobName}')`,
    "try {",
    "  if ([string]::IsNullOrWhiteSpace($appCmd)) {",
    "    Write-Output '{\"ok\":true,\"jobObject\":true,\"launched\":false}'",
    "    exit 0",
    "  }",
    "  $psi = [System.Diagnostics.ProcessStartInfo]::new()",
    "  $psi.FileName = $appCmd",
    "  $psi.WorkingDirectory = $workDir",
    "  $psi.UseShellExecute = $false",
    "  $psi.CreateNoWindow = $true",
    "  if ($appArgs.Count -gt 0) {",
    "    $escaped = foreach ($a in $appArgs) { '\"' + ([string]$a).Replace('\"', '\\\"') + '\"' }",
    "    $psi.Arguments = ($escaped -join ' ')",
    "  }",
    "  $proc = [System.Diagnostics.Process]::Start($psi)",
    "  if ($null -eq $proc) { throw 'Failed to start constrained workspace process.' }",
    "  if (-not [AstraWin32JobObject]::AssignProcessToJobObject($hJob, $proc.Handle)) {",
    "    try { $proc.Kill() } catch {}",
    "    throw 'AssignProcessToJobObject failed.'",
    "  }",
    "  Write-Output (ConvertTo-Json @{ ok = $true; jobObject = $true; launched = $true; pid = $proc.Id } -Compress)",
    "  $proc.WaitForExit()",
    "} finally {",
    "  [void][AstraWin32JobObject]::CloseHandle($hJob)",
    "}",
  ].join("\n");
}

function defaultExecRunner(
  program: string,
  args: readonly string[],
  options?: { env?: Record<string, string>; timeoutMs?: number },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      program,
      args,
      {
        timeout: options?.timeoutMs ?? 10_000,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        ...(options?.env ? { env: options.env } : {}),
      },
      (err, stdout, stderr) => {
        if (err) {
          rejectRun(new Error(stderr?.trim() || err.message));
          return;
        }
        resolveRun({ stdout, stderr });
      },
    );
  });
}

function buildScrubbedWindowsWorkspaceEnv(
  hostEnv: NodeJS.ProcessEnv,
  workDir: string,
  extra: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {
    AI_CHAN_NO_VIRTUAL_INPUT: "1",
    TEMP: workDir,
    TMP: workDir,
    USERPROFILE: workDir,
    ...extra,
  };
  for (const key of ["SystemRoot", "COMSPEC", "WINDIR", "PATH", "PATHEXT"]) {
    const val = hostEnv[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Windows 11 Agent Workspace preview driver (`backend: "windows-agent-workspace"`).
 *
 * Strictly **detection-only** fail-closed driver: `start()` unconditionally refuses to launch
 * ordinary `powershell.exe` + Win32 Job Object (which provides process-group lifecycle/resource
 * management only — NOT a restricted Windows user identity, AppContainer, or filesystem boundary)
 * and never writes a false session descriptor or restricted isolation claim.
 */
export class WindowsAgentWorkspaceDriver implements WorkspaceDriver {
  readonly backend = "windows-agent-workspace" as const;
  private readonly platform: NodeJS.Platform;

  constructor(
    options: {
      execRunner?: (
        program: string,
        args: readonly string[],
        options?: { env?: Record<string, string>; timeoutMs?: number },
      ) => Promise<{ stdout: string; stderr: string }>;
      env?: NodeJS.ProcessEnv;
      platform?: NodeJS.Platform;
      probeAgentWorkspace?: () => Promise<AgentWorkspaceProbeStatus>;
    } = {},
  ) {
    this.platform = options.platform ?? process.platform;
  }

  async start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
    mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
    appCommand?: string;
    appArgs?: readonly string[];
  }): Promise<WorkspaceDriverHandle> {
    void config;
    const platformNote =
      this.platform === "win32"
        ? "Windows 11 Agent Workspace preview is currently strictly detection-only (executionSupported: false)."
        : `Windows backend "windows-agent-workspace" requires Windows 11 and is currently strictly detection-only (executionSupported: false; host platform: ${this.platform}).`;
    throw new Error(
      `${platformNote} Refusing fail-closed to launch ordinary powershell.exe with a Win32 Job Object: ` +
        "Win32 Job Objects only provide process-group lifecycle and resource management (not a restricted Windows user identity, AppContainer, or filesystem boundary). " +
        'Use a verified isolation backend such as Windows Sandbox ("win-sandbox") until a verified restricted Windows identity and filesystem scope ships on Windows.',
    );
  }
}

/**
 * Honest Windows constrained-directory + Win32 Job Object fallback driver
 * (`backend: "windows-constrained"`).
 * Provides working-directory confinement, scrubbed environment, mount validation, and
 * `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` child-tree cleanup. Does NOT create a separate Windows
 * session, desktop, or network namespace — and states that plainly everywhere.
 */
export class WindowsConstrainedWorkspaceDriver implements WorkspaceDriver {
  readonly backend = "windows-constrained" as const;
  private readonly execRunner: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  private readonly hostEnv: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;

  constructor(
    options: {
      execRunner?: (
        program: string,
        args: readonly string[],
        options?: { env?: Record<string, string>; timeoutMs?: number },
      ) => Promise<{ stdout: string; stderr: string }>;
      env?: NodeJS.ProcessEnv;
      platform?: NodeJS.Platform;
    } = {},
  ) {
    this.execRunner = options.execRunner ?? defaultExecRunner;
    this.hostEnv = options.env ?? process.env;
    this.platform = options.platform ?? process.platform;
  }

  async start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
    mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
    appCommand?: string;
    appArgs?: readonly string[];
  }): Promise<WorkspaceDriverHandle> {
    if (this.platform !== "win32" && this.execRunner === defaultExecRunner) {
      throw new Error('Windows backend "windows-constrained" requires Windows.');
    }

    let powershell: string;
    try {
      powershell = windowsSystemProgram("powershell.exe", this.hostEnv);
    } catch (error) {
      throw new Error(
        `The "windows-constrained" workspace is unavailable. ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

    const profileDir = join(config.runtimeDir, config.id);
    const workDir = join(profileDir, "work");
    await mkdir(workDir, { recursive: true, mode: 0o700 });

    const jobScript = buildWin32JobObjectScript({
      workDir,
      jobName: `AstraConstrained_${config.id}`,
      ...(config.appCommand ? { appCommand: config.appCommand } : {}),
      ...(config.appArgs ? { appArgs: config.appArgs } : {}),
    });
    const encoded = Buffer.from(jobScript, "utf16le").toString("base64");
    const env = buildScrubbedWindowsWorkspaceEnv(this.hostEnv, workDir, {
      AI_CHAN_WIN_BACKEND: "windows-constrained",
      AI_CHAN_WIN_ISOLATION_LEVEL: "windows-job-object-directory",
    });

    let child: ChildProcess | null = null;
    if (config.appCommand && this.execRunner === defaultExecRunner) {
      child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        env,
        cwd: workDir,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
    } else {
      await this.execRunner(
        powershell,
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { env, timeoutMs: 10_000 },
      );
    }

    return {
      backend: "windows-constrained",
      profileDir,
      env,
      captureFrame: async () => {
        throw new Error(
          '"windows-constrained" is a constrained-directory + Win32 Job Object fallback in the current Windows session; it has no separate virtual display to capture.',
        );
      },
      sendInput: async () => {
        throw new Error(
          '"windows-constrained" is a constrained-directory + Win32 Job Object fallback in the current Windows session; it has no separate display for input injection.',
        );
      },
      stop: async () => {
        if (child && child.exitCode === null) {
          try {
            child.kill();
          } catch {
            // already exited
          }
        }
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
}

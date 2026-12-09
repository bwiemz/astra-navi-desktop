/**
 * Which isolated-workspace backend a host can really run.
 *
 * A workspace is meant to be a separate desktop she works in, with a real picture to watch and
 * real input when the user takes over. Only some backends deliver that, and only where their
 * programs are installed. This module answers "which one, here, now?" by asking the host, and
 * says plainly when the answer is none: there is no stand-in to fall back to.
 */
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import { windowsSystemProgram, type WindowsSystemProgramName } from "./windowsPrograms.ts";
import type {
  AgentWorkspaceProbeStatus,
  IsolatedWorkspaceSummaryView,
  WorkspaceBackendCapabilityView,
  WorkspaceIsolationLevel,
} from "../shared/windowsAgentPlatform.ts";

/** Every backend a caller may ask for by name. */
export const SELECTABLE_WORKSPACE_BACKENDS = [
  "kwin-xwayland",
  "kwin-wayland",
  "xvfb",
  "bwrap-headless",
  "windows-agent-workspace",
  "windows-constrained",
  "win-desktop",
  "win-sandbox",
  "macos-sandbox",
] as const;

export type SelectableWorkspaceBackend = (typeof SELECTABLE_WORKSPACE_BACKENDS)[number];

/**
 * The label of the in-process stand-in the tests use. It is not in
 * `SELECTABLE_WORKSPACE_BACKENDS`: no name, default or host can select it. A workspace carries
 * it only when a test hands the manager a driver of its own.
 */
export const TEST_DOUBLE_WORKSPACE_BACKEND = "test-double";

export type WorkspaceBackend = SelectableWorkspaceBackend | typeof TEST_DOUBLE_WORKSPACE_BACKEND;

/**
 * Backends that give a separate display with a real picture and real input, per platform, in
 * the order they are tried when no backend is named. Windows and macOS have none: their
 * backends only check that a second desktop or a sandbox profile could be made.
 */
export const DEFAULT_WORKSPACE_BACKENDS: Readonly<
  Partial<Record<NodeJS.Platform, readonly SelectableWorkspaceBackend[]>>
> = {
  linux: ["xvfb", "kwin-xwayland"],
};

/** The X libraries the picture and the input of an X display are driven through. */
export const WORKSPACE_X_LIBRARIES = ["libX11.so.6", "libXtst.so.6"] as const;

interface BackendRequirement {
  readonly platform: NodeJS.Platform;
  readonly programs: readonly string[];
  /** Windows' own programs, looked for by their full paths only (`windowsSystemProgram`). */
  readonly systemPrograms?: readonly WindowsSystemProgramName[];
  /** Shared libraries python3 must be able to load. */
  readonly libraries: readonly string[];
}

const BACKEND_REQUIREMENTS: Readonly<Record<SelectableWorkspaceBackend, BackendRequirement>> = {
  xvfb: { platform: "linux", programs: ["Xvfb", "python3"], libraries: WORKSPACE_X_LIBRARIES },
  "kwin-xwayland": {
    platform: "linux",
    programs: ["kwin_wayland", "Xwayland", "python3"],
    libraries: WORKSPACE_X_LIBRARIES,
  },
  "kwin-wayland": { platform: "linux", programs: ["kwin_wayland", "spectacle"], libraries: [] },
  "bwrap-headless": { platform: "linux", programs: ["bwrap"], libraries: [] },
  // The workspace starts Windows' own PowerShell by its full path: that one decides, never a
  // powershell.exe found on PATH.
  "windows-agent-workspace": {
    platform: "win32",
    programs: [],
    systemPrograms: ["powershell.exe"],
    libraries: [],
  },
  "windows-constrained": {
    platform: "win32",
    programs: [],
    systemPrograms: ["powershell.exe"],
    libraries: [],
  },
  "win-desktop": {
    platform: "win32",
    programs: [],
    systemPrograms: ["powershell.exe"],
    libraries: [],
  },
  "win-sandbox": { platform: "win32", programs: [], libraries: [] },
  "macos-sandbox": { platform: "darwin", programs: ["sandbox-exec"], libraries: [] },
};

/** What the selection asks of the host. Injected in tests. */
export interface WorkspaceHostProbe {
  readonly platform: NodeJS.Platform;
  /** True when a program of this name is on PATH and may be run. */
  hasProgram(name: string): Promise<boolean>;
  /**
   * True when one of Windows' own programs is there at its full path under a checked
   * `%SystemRoot%` (`windowsSystemProgram`). Left out, none is taken to be there.
   */
  hasSystemProgram?(name: WindowsSystemProgramName): Promise<boolean>;
  /** True when python3 can load every one of these shared libraries. */
  canLoadLibraries(names: readonly string[]): Promise<boolean>;
}

export interface HostProbeOptions {
  readonly platform?: NodeJS.Platform;
  /** The PATH to search. Read from the environment at each question when left out. */
  readonly pathEnv?: string;
  /** Where `SystemRoot` is read from. The process's environment when left out. */
  readonly env?: NodeJS.ProcessEnv;
  /** Whether a file at a full path may be run (a stand-in in tests). */
  readonly runnable?: (path: string) => Promise<boolean>;
}

const LIBRARY_PROBE_SCRIPT = [
  "import ctypes, sys",
  "for name in sys.argv[1:]:",
  "    ctypes.CDLL(name)",
].join("\n");

/**
 * Asks the real host. Nothing is remembered between questions, so a program installed or
 * removed while the app runs is seen the next time a workspace is asked for.
 */
export function createWorkspaceHostProbe(options: HostProbeOptions = {}): WorkspaceHostProbe {
  const platform = options.platform ?? process.platform;
  const pathDirs = (): string[] =>
    (options.pathEnv ?? process.env["PATH"] ?? "")
      .split(delimiter)
      .filter((dir) => dir.length > 0 && isAbsolute(dir));

  const hasProgram = async (name: string): Promise<boolean> => {
    if (!name || name.includes("/") || name.includes("\\") || name.includes("\0")) return false;
    for (const dir of pathDirs()) {
      try {
        await access(join(dir, name), fsConstants.X_OK);
        return true;
      } catch {
        // not in this folder
      }
    }
    return false;
  };

  const canLoadLibraries = (names: readonly string[]): Promise<boolean> => {
    if (names.length === 0) return Promise.resolve(true);
    return new Promise((resolveProbe) => {
      execFile(
        "python3",
        ["-I", "-c", LIBRARY_PROBE_SCRIPT, ...names],
        { timeout: 8000, env: { PATH: pathDirs().join(delimiter) } },
        (error) => resolveProbe(!error),
      );
    });
  };

  const runnable =
    options.runnable ??
    (async (path: string): Promise<boolean> =>
      access(path, fsConstants.X_OK).then(
        () => true,
        () => false,
      ));
  const hasSystemProgram = async (name: WindowsSystemProgramName): Promise<boolean> => {
    if (platform !== "win32") return false;
    let path: string;
    try {
      path = windowsSystemProgram(name, options.env ?? process.env);
    } catch {
      // SystemRoot is not a local folder: nothing of Windows' own can be named.
      return false;
    }
    return runnable(path);
  };

  return { platform, hasProgram, hasSystemProgram, canLoadLibraries };
}

export interface WorkspaceBackendCheck {
  readonly backend: SelectableWorkspaceBackend;
  readonly usable: boolean;
  /** Programs and libraries that were looked for and not found. */
  readonly missing: readonly string[];
  /** Why not, or what was found. Always non-empty. */
  readonly reason: string;
}

/** Whether the host has what one backend needs. Starts nothing. */
export async function checkWorkspaceBackend(
  backend: SelectableWorkspaceBackend,
  probe: WorkspaceHostProbe,
): Promise<WorkspaceBackendCheck> {
  const need = BACKEND_REQUIREMENTS[backend];
  if (need.platform !== probe.platform) {
    return {
      backend,
      usable: false,
      missing: [],
      reason: `"${backend}" runs on ${need.platform} only; this is ${probe.platform}`,
    };
  }
  const missing: string[] = [];
  for (const program of need.programs) {
    if (!(await probe.hasProgram(program))) missing.push(program);
  }
  for (const program of need.systemPrograms ?? []) {
    if (!(await probe.hasSystemProgram?.(program))) missing.push(program);
  }
  if (
    need.libraries.length > 0 &&
    !missing.includes("python3") &&
    !(await probe.canLoadLibraries(need.libraries))
  ) {
    missing.push(...need.libraries);
  }
  if (missing.length > 0) {
    return { backend, usable: false, missing, reason: `"${backend}" needs ${missing.join(", ")}` };
  }
  return { backend, usable: true, missing: [], reason: `"${backend}" has what it needs` };
}

export interface WorkspaceAvailability {
  readonly available: boolean;
  readonly platform: NodeJS.Platform;
  /** The backend a new workspace would try first. Absent when none can run. */
  readonly backend?: SelectableWorkspaceBackend;
  /** Every backend that can run here, in the order a new workspace would try them. */
  readonly candidates: readonly SelectableWorkspaceBackend[];
  /** What was looked at, backend by backend. */
  readonly checks: readonly WorkspaceBackendCheck[];
  /** For the user: what will be used, or why nothing can be and what to install. */
  readonly message: string;
}

const LINUX_INSTALL_HINT =
  "Install Xvfb with the X test library and python3 " +
  '(Debian or Ubuntu: "sudo apt install xvfb libxtst6 python3"; ' +
  'Fedora: "sudo dnf install xorg-x11-server-Xvfb libXtst python3"; ' +
  'Arch: "sudo pacman -S xorg-server-xvfb libxtst python"), ' +
  "or KWin with Xwayland (kwin_wayland and Xwayland).";

const NO_BACKEND_REASON: Readonly<Partial<Record<NodeJS.Platform, string>>> = {
  win32:
    "on Windows there is no backend yet that gives her a separate desktop with a real picture " +
    'and real input ("win-desktop" and "win-sandbox" only check that one could be made). ' +
    "There is nothing to install.",
  darwin:
    "on macOS there is no backend yet that gives her a separate desktop with a real picture " +
    'and real input ("macos-sandbox" only checks that a sandbox profile is accepted). ' +
    "There is nothing to install.",
};

const UNAVAILABLE_PREFIX = "The isolated workspace is not available on this system";

/**
 * Which real backends this host can run, and in what order. Starts nothing: a backend listed
 * here has its programs, and whether it then starts is only known by starting it.
 */
export async function describeWorkspaceAvailability(
  probe: WorkspaceHostProbe,
): Promise<WorkspaceAvailability> {
  const wanted = DEFAULT_WORKSPACE_BACKENDS[probe.platform] ?? [];
  const checks: WorkspaceBackendCheck[] = [];
  for (const backend of wanted) {
    checks.push(await checkWorkspaceBackend(backend, probe));
  }
  const candidates = checks.filter((check) => check.usable).map((check) => check.backend);
  const first = candidates[0];
  if (first !== undefined) {
    return {
      available: true,
      platform: probe.platform,
      backend: first,
      candidates,
      checks,
      message: `The isolated workspace will use "${first}" on this system.`,
    };
  }
  let why: string;
  if (wanted.length === 0) {
    why =
      NO_BACKEND_REASON[probe.platform] ??
      `there is no backend for ${probe.platform}. There is nothing to install.`;
  } else {
    why = `${checks.map((check) => check.reason).join("; ")}. ${LINUX_INSTALL_HINT}`;
  }
  return {
    available: false,
    platform: probe.platform,
    candidates: [],
    checks,
    message: `${UNAVAILABLE_PREFIX}: ${why}`,
  };
}

/**
 * Thrown when a workspace was asked for without naming a backend and no real one can run. The
 * message is written for the user: the reason, and what to install where that would help.
 */
export class WorkspaceUnavailableError extends Error {
  readonly code = "WORKSPACE_UNAVAILABLE";
  readonly availability: WorkspaceAvailability;
  /** Backends that had their programs but did not start, with the error each gave. */
  readonly startFailures: readonly { backend: SelectableWorkspaceBackend; error: string }[];

  constructor(
    availability: WorkspaceAvailability,
    startFailures: readonly { backend: SelectableWorkspaceBackend; error: string }[] = [],
  ) {
    super(
      startFailures.length > 0
        ? `${UNAVAILABLE_PREFIX}: ${startFailures
            .map((failure) => `"${failure.backend}" did not start (${failure.error})`)
            .join("; ")}.`
        : availability.message,
    );
    this.name = "WorkspaceUnavailableError";
    this.availability = availability;
    this.startFailures = startFailures;
  }
}

export function isSelectableWorkspaceBackend(value: unknown): value is SelectableWorkspaceBackend {
  return (
    typeof value === "string" &&
    (SELECTABLE_WORKSPACE_BACKENDS as readonly string[]).includes(value)
  );
}

/**
 * Honest capability and isolation description for each selectable workspace backend.
 * Never overstates isolation: Windows constrained fallback and macOS Seatbelt explicitly state
 * that they share the user's logon session and have no separate virtual display.
 */
export function describeWorkspaceBackendCapability(
  backend: WorkspaceBackend,
  available: boolean,
): WorkspaceBackendCapabilityView {
  switch (backend) {
    case "xvfb":
      return {
        backend,
        platform: "linux",
        isolationLevel: "linux-display-bwrap",
        available,
        hasRealDisplay: true,
        hasSessionIsolation: true,
        hasProcessIsolation: true,
        hasFilesystemIsolation: true,
        hasNetworkIsolation: true,
        previewOnly: false,
        summary: "Isolated Xvfb virtual display + rootless bubblewrap (PID/IPC/user/net namespaces).",
        honestLimitation: "Linux only; requires Xvfb, python3, libX11, libXtst, and bwrap for sandboxed apps.",
      };
    case "kwin-xwayland":
      return {
        backend,
        platform: "linux",
        isolationLevel: "linux-display-bwrap",
        available,
        hasRealDisplay: true,
        hasSessionIsolation: true,
        hasProcessIsolation: true,
        hasFilesystemIsolation: true,
        hasNetworkIsolation: true,
        previewOnly: false,
        summary: "Nested KWin Wayland + Xwayland virtual display + isolated D-Bus + rootless bubblewrap.",
        honestLimitation: "Linux/KDE only; requires kwin_wayland, Xwayland, python3, libX11, libXtst, and bwrap.",
      };
    case "kwin-wayland":
      return {
        backend,
        platform: "linux",
        isolationLevel: "linux-display-bwrap",
        available,
        hasRealDisplay: true,
        hasSessionIsolation: true,
        hasProcessIsolation: true,
        hasFilesystemIsolation: false,
        hasNetworkIsolation: false,
        previewOnly: false,
        summary: "Nested KWin Wayland virtual display with Spectacle capture.",
        honestLimitation: "No isolated XTEST input injection or sandboxed app launch; prefer xvfb or kwin-xwayland.",
      };
    case "bwrap-headless":
      return {
        backend,
        platform: "linux",
        isolationLevel: "linux-bwrap-headless",
        available,
        hasRealDisplay: false,
        hasSessionIsolation: true,
        hasProcessIsolation: true,
        hasFilesystemIsolation: true,
        hasNetworkIsolation: true,
        previewOnly: false,
        summary: "Headless rootless bubblewrap sandbox (PID/IPC/user/net namespaces, explicit mounts).",
        honestLimitation: "No virtual display: frame capture and UI input injection are unavailable.",
      };
    case "windows-agent-workspace":
      return {
        backend,
        platform: "win32",
        isolationLevel: "windows-agent-workspace-detection-only",
        available: false,
        hasRealDisplay: false,
        hasSessionIsolation: false,
        hasProcessIsolation: false,
        hasFilesystemIsolation: false,
        hasNetworkIsolation: false,
        previewOnly: true,
        summary: "Windows 11 Agent Workspace preview probe (strictly detection-only; execution disabled).",
        honestLimitation:
          "Detection-only: refuses ordinary PowerShell + Win32 Job Object launch because Job Objects provide process-group lifecycle/resource management only (not a restricted Windows user identity, AppContainer, or filesystem boundary). Use a verified isolation backend such as Windows Sandbox (win-sandbox) until verified restricted identity + filesystem scope ships.",
      };
    case "windows-constrained":
      return {
        backend,
        platform: "win32",
        isolationLevel: "windows-job-object-directory",
        available,
        hasRealDisplay: false,
        hasSessionIsolation: false,
        hasProcessIsolation: true,
        hasFilesystemIsolation: false,
        hasNetworkIsolation: false,
        previewOnly: false,
        summary: "Windows constrained working directory + Win32 Job Object (KILL_ON_JOB_CLOSE) + scrubbed env.",
        honestLimitation:
          "Shares your Windows logon session, user identity, filesystem permissions, network, and desktop (Win32 Job Objects provide process-group lifecycle/resource management only; NOT a restricted identity, AppContainer, filesystem boundary, or separate Windows session). Opt-in fallback only.",
      };
    case "win-desktop":
      return {
        backend,
        platform: "win32",
        isolationLevel: "windows-secondary-desktop-probe",
        available,
        hasRealDisplay: false,
        hasSessionIsolation: false,
        hasProcessIsolation: false,
        hasFilesystemIsolation: false,
        hasNetworkIsolation: false,
        previewOnly: false,
        summary: "Win32 CreateDesktop secondary desktop availability probe.",
        honestLimitation: "Verification probe only: keeps no live desktop open and offers no picture or input.",
      };
    case "win-sandbox":
      return {
        backend,
        platform: "win32",
        isolationLevel: "windows-secondary-desktop-probe",
        available,
        hasRealDisplay: false,
        hasSessionIsolation: false,
        hasProcessIsolation: false,
        hasFilesystemIsolation: false,
        hasNetworkIsolation: true,
        previewOnly: false,
        summary: "Generates locked-down Windows Sandbox (.wsb) XML with networking/clipboard/mic disabled.",
        honestLimitation: "Config generator/probe only; requires launching Windows Sandbox separately.",
      };
    case "macos-sandbox":
      return {
        backend,
        platform: "darwin",
        isolationLevel: "macos-seatbelt-profile",
        available,
        hasRealDisplay: false,
        hasSessionIsolation: false,
        hasProcessIsolation: true,
        hasFilesystemIsolation: true,
        hasNetworkIsolation: false,
        previewOnly: false,
        summary: "macOS Seatbelt (sandbox-exec) profile check.",
        honestLimitation: "No separate virtual display or live input; profile acceptance check only.",
      };
    case "test-double":
      return {
        backend,
        platform: process.platform,
        isolationLevel: "unavailable",
        available: false,
        hasRealDisplay: false,
        hasSessionIsolation: false,
        hasProcessIsolation: false,
        hasFilesystemIsolation: false,
        hasNetworkIsolation: false,
        previewOnly: false,
        summary: "In-process test double (tests only; never selectable in the app).",
        honestLimitation: "Test stand-in only.",
      };
  }
}

/**
 * Produces an honest cross-OS summary of Isolated Workspace backends on the current host,
 * combining `describeWorkspaceAvailability` with optional Windows 11 Agent Workspace probe data.
 */
export async function describeCrossOsWorkspaceSummary(
  probe: WorkspaceHostProbe,
  agentWorkspaceProbe?: AgentWorkspaceProbeStatus | null,
): Promise<IsolatedWorkspaceSummaryView> {
  const availability = await describeWorkspaceAvailability(probe);
  const platformBackends = SELECTABLE_WORKSPACE_BACKENDS.filter(
    (b) => BACKEND_REQUIREMENTS[b].platform === probe.platform,
  );
  const backends: WorkspaceBackendCapabilityView[] = [];
  for (const b of platformBackends) {
    let usable: boolean;
    if (b === "windows-agent-workspace") {
      // Strictly detection-only until verified restricted Windows identity + filesystem scope ships.
      usable = false;
    } else if (b === "windows-constrained") {
      usable =
        agentWorkspaceProbe !== undefined && agentWorkspaceProbe !== null
          ? agentWorkspaceProbe.fallbackConstrainedAvailable
          : (await checkWorkspaceBackend(b, probe)).usable;
    } else {
      usable = (await checkWorkspaceBackend(b, probe)).usable;
    }
    backends.push(describeWorkspaceBackendCapability(b, usable));
  }

  let isolationLevel: WorkspaceIsolationLevel = "unavailable";
  if (availability.available && availability.backend) {
    isolationLevel = describeWorkspaceBackendCapability(availability.backend, true).isolationLevel;
  } else if (probe.platform === "win32" && agentWorkspaceProbe?.detected) {
    isolationLevel = "windows-agent-workspace-detection-only";
  } else if (probe.platform === "win32" && agentWorkspaceProbe?.fallbackConstrainedAvailable) {
    isolationLevel = "windows-job-object-directory";
  } else if (probe.platform === "darwin" && backends.some((b) => b.backend === "macos-sandbox" && b.available)) {
    isolationLevel = "macos-seatbelt-profile";
  } else if (probe.platform === "linux" && backends.some((b) => b.backend === "bwrap-headless" && b.available)) {
    isolationLevel = "linux-bwrap-headless";
  }

  const summary = availability.available
    ? availability.message
    : probe.platform === "win32" && agentWorkspaceProbe
      ? agentWorkspaceProbe.reason
      : availability.message;

  return {
    platform: probe.platform,
    defaultBackend: availability.backend ?? null,
    available: availability.available,
    isolationLevel,
    summary,
    backends,
  };
}

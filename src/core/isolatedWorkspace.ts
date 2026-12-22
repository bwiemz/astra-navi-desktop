import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve } from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { z } from "zod";
import {
  MissionWorktreeManager,
  type CreateMissionWorktreeOptions,
  type GitExecRunner,
  type IssuePcOnlyMergeApprovalOptions,
  type MissionWorktreeInfo,
  type PcOnlyMergeApprovalToken,
  type WorktreeCleanupOptions,
  type WorktreeCleanupResult,
  type WorktreeDiffPreview,
  type WorktreeMergeRequest,
  type WorktreeMergeResult,
} from "./missionWorktree.ts";
import type { PolicyContext } from "./permissions.ts";
import { generateSecondaryDesktopScript, generateWindowsSandboxConfig } from "./platform/winSandbox.ts";
import {
  canonical,
  isBroadPath,
  isDarwinRootSystemSymlink,
  isPrivatePath,
  isSensitivePath,
} from "./riskRules.ts";
import {
  checkWorkspaceBackend,
  createWorkspaceHostProbe,
  describeCrossOsWorkspaceSummary,
  describeWorkspaceAvailability,
  describeWorkspaceBackendCapability,
  isSelectableWorkspaceBackend,
  WorkspaceUnavailableError,
  type SelectableWorkspaceBackend,
  type WorkspaceAvailability,
  type WorkspaceBackend,
  type WorkspaceHostProbe,
} from "./workspaceBackendSelect.ts";
import {
  WindowsAgentWorkspaceDriver,
  WindowsConstrainedWorkspaceDriver,
} from "./windowsAgentPlatform/agentWorkspace.ts";
import type {
  AgentWorkspaceProbeStatus,
  IsolatedWorkspaceSummaryView,
  WorkspaceIsolationLevel,
} from "../shared/windowsAgentPlatform.ts";
import { windowsSystemProgram } from "./windowsPrograms.ts";
import {
  buildXauthorityFile,
  encodeXImageAsPng,
  endProcessesByEnvEntry,
  MAX_X_IMAGE_PIXELS,
  processStartTime,
  readDisplayNumber,
  removeStaleXDisplayFiles,
  WORKSPACE_WATCHDOG_SCRIPT,
  workspaceProcessMarker,
  X_CAPTURE_PYTHON_SCRIPT,
  XImageHeaderSchema,
} from "./workspaceXDisplay.ts";

export {
  MissionWorktreeManager,
  validateGitRefName,
  validateMissionWorktreeId,
  type CreateMissionWorktreeOptions,
  type GitExecRunner,
  type IssuePcOnlyMergeApprovalOptions,
  type MissionWorktreeInfo,
  type MissionWorktreeManagerOptions,
  type PcOnlyMergeApprovalToken,
  type WorktreeCleanupOptions,
  type WorktreeCleanupResult,
  type WorktreeDiffPreview,
  type WorktreeMergeBlockReason,
  type WorktreeMergeRequest,
  type WorktreeMergeResult,
} from "./missionWorktree.ts";

export {
  DEFAULT_WORKSPACE_BACKENDS,
  SELECTABLE_WORKSPACE_BACKENDS,
  TEST_DOUBLE_WORKSPACE_BACKEND,
  WorkspaceUnavailableError,
  type SelectableWorkspaceBackend,
  type WorkspaceAvailability,
  type WorkspaceBackend,
  type WorkspaceHostProbe,
} from "./workspaceBackendSelect.ts";

const execFileAsync = promisify(execFile);

export type WorkspaceState =
  | "idle"
  | "running_isolated"
  | "user_watching"
  | "user_takeover"
  | "handed_back"
  | "stopped";

export type WorkspaceControl = "agent_control" | "user_control" | "none";

export type WorkspaceStatus = "ready" | "running" | "stopped" | "error";

export const WORKSPACE_INPUT_KINDS = [
  "pointer_move",
  "pointer_click",
  "pointer_down",
  "pointer_up",
  "scroll",
  "key",
  "type",
] as const;

export const WorkspaceInputEventSchema = z.object({
  kind: z.enum(WORKSPACE_INPUT_KINDS),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  button: z.enum(["left", "right", "middle"]).optional(),
  clicks: z.number().int().min(1).max(5).optional(),
  deltaY: z.number().finite().optional(),
  key: z.string().min(1).max(128).optional(),
  keys: z.array(z.string().min(1).max(128)).max(16).optional(),
  text: z.string().max(4096).optional(),
  source: z.enum(["user", "agent"]).optional(),
});

export const WorkspaceMountSpecSchema = z.object({
  hostPath: z.string().min(1),
  containerPath: z.string().min(1).optional(),
  readOnly: z.boolean().optional(),
});

export interface WorkspaceMountSpec {
  hostPath: string;
  containerPath?: string;
  readOnly?: boolean;
}

export interface WorkspaceFrame {
  mimeType: "image/png";
  base64: string;
  width: number;
  height: number;
  capturedAt: string;
}

export interface WorkspaceInputEvent {
  kind:
    | "pointer_move"
    | "pointer_click"
    | "pointer_down"
    | "pointer_up"
    | "scroll"
    | "key"
    | "type";
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  clicks?: number;
  deltaY?: number;
  key?: string;
  keys?: string[];
  text?: string;
  source?: "user" | "agent";
}

export interface CreateWorkspaceOptions {
  id?: string;
  name?: string;
  backend?: string;
  width?: number;
  height?: number;
  mounts?: readonly (string | WorkspaceMountSpec)[];
  appCommand?: string;
  appArgs?: readonly string[];
}

export interface IsolatedWorkspaceInfo {
  id: string;
  name: string;
  backend: WorkspaceBackend;
  isolationLevel?: WorkspaceIsolationLevel;
  isolationNote?: string;
  status: WorkspaceStatus;
  state: WorkspaceState;
  control: WorkspaceControl;
  display?: string;
  waylandDisplay?: string;
  atSpiBusAddress?: string;
  socketDir?: string;
  profileDir?: string;
  width: number;
  height: number;
  mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
  env: Readonly<Record<string, string>>;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}

export interface WorkspaceDriverHandle {
  backend: WorkspaceBackend;
  display?: string;
  waylandDisplay?: string;
  atSpiBusAddress?: string;
  socketDir?: string;
  profileDir: string;
  env: Record<string, string>;
  captureFrame(): Promise<WorkspaceFrame>;
  sendInput(event: WorkspaceInputEvent): Promise<void>;
  stop(): Promise<void>;
}

export interface WorkspaceDriver {
  readonly backend: WorkspaceBackend;
  start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
    mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
    appCommand?: string;
    appArgs?: readonly string[];
  }): Promise<WorkspaceDriverHandle>;
}

export interface IsolatedWorkspaceManagerOptions {
  /**
   * Where each workspace keeps its profile folder. The caller decides: there is no default, so
   * nothing lands in a shared, guessable place by accident.
   */
  runtimeDir: string;
  workspaceDir?: string;
  dataDir?: string;
  homeDir?: string;
  /** Use this backend when none is named, instead of the first real one the host can run. */
  defaultBackend?: SelectableWorkspaceBackend;
  /**
   * A driver of the caller's own, used for every workspace that does not name another backend.
   * The tests pass their in-process stand-in here; the app passes nothing.
   */
  driver?: WorkspaceDriver;
  /** What the host has. Asked each time a workspace is created without naming a backend. */
  hostProbe?: WorkspaceHostProbe;
  /** Builds the driver for a named backend. For tests of the selection. */
  driverFactory?: (backend: SelectableWorkspaceBackend) => WorkspaceDriver;
  execRunner?: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Optional custom git runner for isolated mission worktrees (`SA-7a`). */
  gitExec?: GitExecRunner;
  /** Optional HMAC secret for `pcOnly` worktree merge approval tokens (`SA-7a`). */
  worktreeApprovalSecret?: Buffer;
  /** Platform override for cross-platform path validation tests. */
  platform?: NodeJS.Platform;
  /** When true, `dispose()` leaves unmerged active mission worktrees intact for restart recovery (`cleanupAllWorktrees("handsOff")` still removes all). */
  preservePendingWorktreesOnDispose?: boolean;
  now?: () => Date;
}

export type WorkspaceControlListener = (event: {
  workspaceId: string;
  state: WorkspaceState;
  control: WorkspaceControl;
  status: WorkspaceStatus;
}) => void;

const WORKSPACE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const DISPLAY_RE = /^:\d+$/;
const WAYLAND_SOCKET_RE = /^[a-zA-Z0-9._-]{1,40}$/;

function clampDimension(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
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
        maxBuffer: 8 * 1024 * 1024,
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

function binaryExists(name: string): Promise<boolean> {
  return createWorkspaceHostProbe().hasProgram(name);
}

async function allocateShortSocketDir(shortTag: string): Promise<string> {
  const xdg = process.env["XDG_RUNTIME_DIR"];
  const base = xdg && xdg.length > 0 && Buffer.byteLength(xdg, "utf8") < 64 ? xdg : "/tmp";
  await mkdir(base, { recursive: true, mode: 0o700 });
  const prefix = join(base, `anws-${shortTag.slice(0, 6)}-`);
  const dir = await mkdtemp(prefix);
  const sockProbe = join(dir, "wl-isolated-0");
  // Linux sockaddr_un.sun_path is 108 bytes including NUL terminator; enforce < 100 bytes.
  if (Buffer.byteLength(sockProbe, "utf8") >= 100) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw new Error(
      `Isolated Wayland runtime path "${sockProbe}" exceeds safe <100-byte socket limit.`,
    );
  }
  return dir;
}

async function terminateProcessGroup(child: ChildProcess | null, waitMs = 1500): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  const exitPromise = new Promise<void>((resolveExit) => {
    // Not unref'd: when stopping a workspace is the last thing the process does, this wait has
    // to hold the event loop open, or the process exits with the clean-up half done.
    const timer = setTimeout(resolveExit, waitMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolveExit();
    });
  });

  try {
    if (pid && process.platform !== "win32") {
      process.kill(-pid, "SIGTERM");
    } else {
      child.kill("SIGTERM");
    }
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      // already exited
    }
  }
  await exitPromise;
  if (child.exitCode === null && child.signalCode === null) {
    try {
      if (pid && process.platform !== "win32") {
        process.kill(-pid, "SIGKILL");
      } else {
        child.kill("SIGKILL");
      }
    } catch {
      // ignore
    }
  }
}

async function unmountPortalDocIfPresent(socketDir: string): Promise<void> {
  const docDir = join(socketDir, "doc");
  if (!existsSync(docDir)) return;
  for (const cmd of ["fusermount3", "fusermount"]) {
    try {
      await execFileAsync(cmd, ["-u", docDir], { timeout: 2500 });
      return;
    } catch {
      // try fallback
    }
  }
}

const SYSTEM_CONTAINER_PREFIXES = [
  "/proc",
  "/etc",
  "/dev",
  "/sys",
  "/run",
  "/tmp",
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
  "/var",
  "/root",
  "/home",
  "/boot",
  "/opt",
  "/mnt",
  "/media",
] as const;

export function validateContainerPath(raw: string): string {
  if (
    typeof raw !== "string" ||
    !raw.trim() ||
    raw.includes("\0") ||
    raw.includes("\r") ||
    raw.includes("\n") ||
    !raw.startsWith("/")
  ) {
    throw new Error(`Invalid container mount path "${String(raw)}".`);
  }
  const segments = raw.split("/");
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new Error(`Container mount path "${raw}" cannot contain "." or ".." segments.`);
  }
  const norm = posix.normalize(raw).replace(/(?<!\/)\/+$/, "") || "/";
  if (
    norm === "/" ||
    SYSTEM_CONTAINER_PREFIXES.some((prefix) => norm === prefix || norm.startsWith(`${prefix}/`))
  ) {
    throw new Error(`Refused system container mount path "${raw}".`);
  }
  if (
    norm !== "/work" &&
    !norm.startsWith("/work/") &&
    norm !== "/mounts" &&
    !norm.startsWith("/mounts/")
  ) {
    throw new Error(
      `Container mount path "${raw}" must reside under "/work" or "/mounts".`,
    );
  }
  return norm;
}

const BROWSER_KEY_TO_X11: Readonly<Record<string, string>> = {
  enter: "Return",
  return: "Return",
  backspace: "BackSpace",
  tab: "Tab",
  escape: "Escape",
  esc: "Escape",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Prior",
  pagedown: "Next",
  arrowup: "Up",
  up: "Up",
  arrowdown: "Down",
  down: "Down",
  arrowleft: "Left",
  left: "Left",
  arrowright: "Right",
  right: "Right",
  space: "space",
  spacebar: "space",
  control: "Control_L",
  ctrl: "Control_L",
  shift: "Shift_L",
  alt: "Alt_L",
  meta: "Super_L",
  super: "Super_L",
  capslock: "Caps_Lock",
  contextmenu: "Menu",
  printscreen: "Print",
  pause: "Pause",
  numlock: "Num_Lock",
  scrolllock: "Scroll_Lock",
};

const UNSHIFTED_PUNCTUATION_KEYSYMS: Readonly<Record<string, string>> = {
  "-": "minus",
  "=": "equal",
  "[": "bracketleft",
  "]": "bracketright",
  "\\": "backslash",
  ";": "semicolon",
  "'": "apostrophe",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "`": "grave",
};

const SHIFTED_PUNCTUATION_KEYSYMS: Readonly<Record<string, string>> = {
  "!": "exclam",
  "@": "at",
  "#": "numbersign",
  $: "dollar",
  "%": "percent",
  "^": "asciicircum",
  "&": "ampersand",
  "*": "asterisk",
  "(": "parenleft",
  ")": "parenright",
  _: "underscore",
  "+": "plus",
  "{": "braceleft",
  "}": "braceright",
  "|": "bar",
  ":": "colon",
  '"': "quotedbl",
  "<": "less",
  ">": "greater",
  "?": "question",
  "~": "asciitilde",
};

export function mapBrowserKeyToX11Keysym(key: string): { keysym: string; shift: boolean } {
  if (key === " ") return { keysym: "space", shift: false };
  if (key === "\n") return { keysym: "Return", shift: false };
  if (key === "\t") return { keysym: "Tab", shift: false };

  const unshifted = UNSHIFTED_PUNCTUATION_KEYSYMS[key];
  if (unshifted) return { keysym: unshifted, shift: false };

  const shifted = SHIFTED_PUNCTUATION_KEYSYMS[key];
  if (shifted) return { keysym: shifted, shift: true };

  if (key.length === 1) {
    if (/^[A-Z]$/.test(key)) return { keysym: key, shift: true };
    if (/^[a-z0-9]$/.test(key)) return { keysym: key, shift: false };
    const cp = key.codePointAt(0);
    if (cp !== undefined) {
      return { keysym: `U${cp.toString(16).toUpperCase().padStart(4, "0")}`, shift: false };
    }
  }

  const mapped = BROWSER_KEY_TO_X11[key.toLowerCase()];
  if (mapped) return { keysym: mapped, shift: false };

  return { keysym: key, shift: false };
}

/**
 * A python3 script that sends one input event to the X display named by DISPLAY, through the
 * XTEST extension. Every X call has its argument types declared: without them ctypes passes the
 * display pointer as a 32-bit int and the script crashes before anything is sent. It resolves
 * every key before pressing any, and exits with a reason, having typed nothing, when the
 * display's keyboard has no key for one of them.
 */
export function buildIsolatedInputPythonScript(
  event: WorkspaceInputEvent,
  width: number,
  height: number,
): string {
  const keySpec = event.key ? mapBrowserKeyToX11Keysym(event.key) : null;
  const keysSpecs = Array.isArray(event.keys)
    ? event.keys.slice(0, 16).map(mapBrowserKeyToX11Keysym)
    : [];
  const typeSpecs =
    event.kind === "type" && typeof event.text === "string"
      ? Array.from(event.text.slice(0, 4096)).map(mapBrowserKeyToX11Keysym)
      : [];
  const payload = JSON.stringify({
    kind: event.kind,
    x: typeof event.x === "number" ? Math.max(0, Math.min(width - 1, Math.round(event.x))) : 0,
    y: typeof event.y === "number" ? Math.max(0, Math.min(height - 1, Math.round(event.y))) : 0,
    button: event.button === "right" ? 3 : event.button === "middle" ? 2 : 1,
    clicks: Math.max(1, Math.min(3, Math.round(event.clicks ?? 1))),
    deltaY: typeof event.deltaY === "number" ? Math.round(event.deltaY) : 0,
    keySpec,
    keysSpecs,
    typeSpecs,
  });
  return [
    "import ctypes, json, sys",
    `ev = json.loads(${JSON.stringify(payload)})`,
    "x11 = ctypes.CDLL('libX11.so.6')",
    "xtst = ctypes.CDLL('libXtst.so.6')",
    "x11.XOpenDisplay.restype = ctypes.c_void_p",
    "x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
    "x11.XStringToKeysym.restype = ctypes.c_ulong",
    "x11.XStringToKeysym.argtypes = [ctypes.c_char_p]",
    "x11.XKeysymToKeycode.restype = ctypes.c_ubyte",
    "x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]",
    "x11.XSync.restype = ctypes.c_int",
    "x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]",
    "x11.XCloseDisplay.restype = ctypes.c_int",
    "x11.XCloseDisplay.argtypes = [ctypes.c_void_p]",
    "xtst.XTestQueryExtension.restype = ctypes.c_int",
    "xtst.XTestQueryExtension.argtypes = [ctypes.c_void_p] + [ctypes.c_void_p] * 4",
    "xtst.XTestFakeMotionEvent.restype = ctypes.c_int",
    "xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]",
    "xtst.XTestFakeButtonEvent.restype = ctypes.c_int",
    "xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]",
    "xtst.XTestFakeKeyEvent.restype = ctypes.c_int",
    "xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]",
    "dpy = x11.XOpenDisplay(None)",
    "if not dpy:",
    "  sys.stderr.write('cannot open the isolated display\\n')",
    "  sys.exit(2)",
    "q = [ctypes.c_int() for _ in range(4)]",
    "if not xtst.XTestQueryExtension(dpy, *[ctypes.byref(v) for v in q]):",
    "  sys.stderr.write('the isolated display has no XTEST extension, so input cannot be sent\\n')",
    "  sys.exit(3)",
    "def resolve_kc(ksym):",
    "  ks = x11.XStringToKeysym(ksym.encode('utf-8'))",
    "  return x11.XKeysymToKeycode(dpy, ks) if ks else 0",
    "kind = ev['kind']",
    "wanted = []",
    "if kind == 'key':",
    "  wanted = ev['keysSpecs'] if ev['keysSpecs'] else ([ev['keySpec']] if ev['keySpec'] else [])",
    "elif kind == 'type':",
    "  wanted = ev['typeSpecs']",
    "needed = set(s['keysym'] for s in wanted)",
    "if any(s.get('shift') for s in wanted):",
    "  needed.add('Shift_L')",
    "missing = sorted(k for k in needed if not resolve_kc(k))",
    "if missing:",
    "  sys.stderr.write('the isolated display has no key for: ' + ', '.join(missing[:8]) + '\\n')",
    "  sys.exit(5)",
    "def press_spec(spec):",
    "  kc = resolve_kc(spec['keysym'])",
    "  shift_kc = resolve_kc('Shift_L') if spec.get('shift') else 0",
    "  if shift_kc: xtst.XTestFakeKeyEvent(dpy, shift_kc, 1, 0)",
    "  xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)",
    "  xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)",
    "  if shift_kc: xtst.XTestFakeKeyEvent(dpy, shift_kc, 0, 0)",
    "if kind in ('pointer_move', 'pointer_click', 'pointer_down', 'pointer_up'):",
    "  xtst.XTestFakeMotionEvent(dpy, -1, ev['x'], ev['y'], 0)",
    "if kind == 'pointer_down':",
    "  xtst.XTestFakeButtonEvent(dpy, ev['button'], 1, 0)",
    "elif kind == 'pointer_up':",
    "  xtst.XTestFakeButtonEvent(dpy, ev['button'], 0, 0)",
    "elif kind == 'pointer_click':",
    "  for _ in range(ev['clicks']):",
    "    xtst.XTestFakeButtonEvent(dpy, ev['button'], 1, 0)",
    "    xtst.XTestFakeButtonEvent(dpy, ev['button'], 0, 0)",
    "elif kind == 'scroll':",
    "  btn = 5 if ev['deltaY'] >= 0 else 4",
    "  xtst.XTestFakeButtonEvent(dpy, btn, 1, 0)",
    "  xtst.XTestFakeButtonEvent(dpy, btn, 0, 0)",
    "elif kind == 'key':",
    "  if ev['keysSpecs']:",
    "    pressed = []",
    "    for spec in ev['keysSpecs']:",
    "      if spec.get('shift'):",
    "        skc = resolve_kc('Shift_L')",
    "        if skc and skc not in pressed:",
    "          xtst.XTestFakeKeyEvent(dpy, skc, 1, 0)",
    "          pressed.append(skc)",
    "      kc = resolve_kc(spec['keysym'])",
    "      xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)",
    "      pressed.append(kc)",
    "    for kc in reversed(pressed):",
    "      xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)",
    "  elif ev['keySpec']:",
    "    press_spec(ev['keySpec'])",
    "elif kind == 'type':",
    "  for spec in ev['typeSpecs']:",
    "    press_spec(spec)",
    "x11.XSync(dpy, 0)",
    "x11.XCloseDisplay(dpy)",
  ].join("\n");
}

async function waitForFile(path: string, timeoutMs: number, child?: ChildProcess | null): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`Isolated display process exited prematurely with code ${child.exitCode}.`);
    }
    if (existsSync(path)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for isolated display socket at ${path}.`);
}

const SANDBOX_XAUTHORITY_PATH = "/tmp/.astra-workspace-xauthority";

export interface WorkspaceSandboxOptions {
  /** The host folder the program sees as /work, its home. */
  workDir: string;
  mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
  /** The isolated X display the program may draw on. Left out: it gets no display at all. */
  xDisplay?: { number: number; xauthorityPath: string };
}

/**
 * The bubblewrap arguments a program started by a workspace runs under: no network, its own
 * process, IPC and user namespaces, the system folders read-only, the granted mounts, /work as
 * home and a clean environment. With `xDisplay` it also gets the socket and the cookie of that
 * one display, and of no other: the user's own display is not in the sandbox.
 */
export function buildWorkspaceSandboxArgs(options: WorkspaceSandboxOptions): string[] {
  const mounts = options.mounts.map((m) => ({
    ...m,
    containerPath: validateContainerPath(m.containerPath),
  }));
  const args: string[] = [
    "--unshare-all",
    "--unshare-net",
    "--die-with-parent",
    "--new-session",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
  ];
  const systemDirs = ["/usr", "/lib", "/lib64", "/bin", "/etc/alternatives"];
  // Drawing text needs the font configuration; a program with no display does not.
  if (options.xDisplay) systemDirs.push("/etc/fonts");
  for (const sysRo of systemDirs) {
    if (existsSync(sysRo)) {
      args.push("--ro-bind", sysRo, sysRo);
    }
  }
  if (!mounts.some((m) => m.containerPath === "/work")) {
    args.push("--bind", options.workDir, "/work");
  }
  for (const m of mounts) {
    args.push(m.readOnly ? "--ro-bind" : "--bind", m.hostPath, m.containerPath);
  }
  if (options.xDisplay) {
    const socket = `/tmp/.X11-unix/X${options.xDisplay.number}`;
    args.push("--ro-bind", socket, socket);
    args.push("--ro-bind", options.xDisplay.xauthorityPath, SANDBOX_XAUTHORITY_PATH);
  }
  args.push(
    "--chdir",
    "/work",
    "--clearenv",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    "--setenv",
    "HOME",
    "/work",
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--setenv",
    "XDG_CONFIG_HOME",
    "/work/.config",
    "--setenv",
    "XDG_DATA_HOME",
    "/work/.local/share",
    "--setenv",
    "AI_CHAN_NO_VIRTUAL_INPUT",
    "1",
  );
  if (options.xDisplay) {
    args.push(
      "--setenv",
      "DISPLAY",
      `:${options.xDisplay.number}`,
      "--setenv",
      "XAUTHORITY",
      SANDBOX_XAUTHORITY_PATH,
      "--setenv",
      "QT_QPA_PLATFORM",
      "xcb",
      "--setenv",
      "GDK_BACKEND",
      "x11",
    );
  }
  return args;
}

/**
 * The program a workspace was asked to start could not be started, or could never be. The
 * display is not what failed: another backend would fail the same way, and would run the
 * program a second time to find out. So this is reported as it is and nothing else is tried.
 */
export class WorkspaceProgramError extends Error {
  readonly code = "WORKSPACE_PROGRAM_FAILED";

  constructor(message: string) {
    super(message);
    this.name = "WorkspaceProgramError";
  }
}

function assertValidAppCommand(
  backend: string,
  appCommand: unknown,
  appArgs: unknown,
): asserts appCommand is string {
  if (typeof appCommand !== "string" || !appCommand.trim() || appCommand.includes("\0")) {
    throw new WorkspaceProgramError(`Invalid appCommand for ${backend} workspace.`);
  }
  if (
    appArgs !== undefined &&
    (!Array.isArray(appArgs) || appArgs.some((a) => typeof a !== "string" || a.includes("\0")))
  ) {
    throw new WorkspaceProgramError(`Invalid appArgs for ${backend} workspace.`);
  }
}

/**
 * Starts a program under bubblewrap and waits a moment, so that one that cannot start at all
 * (no such program, a refused sandbox) is reported instead of leaving a workspace that looks
 * fine with nothing in it. `onSpawn` gets the process as soon as there is one, so the caller can
 * end it whatever happens next.
 */
function spawnSandboxedProgram(
  fullArgs: readonly string[],
  env: Record<string, string>,
  onSpawn: (proc: ChildProcess) => void,
): Promise<void> {
  return new Promise<void>((resolveSpawn, rejectSpawn) => {
    const proc = spawn("bwrap", [...fullArgs], {
      env,
      stdio: ["ignore", "ignore", "pipe"],
      detached: true,
    });
    onSpawn(proc);
    proc.unref();
    let stderrBuf = "";
    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBuf.length < 8192) stderrBuf += chunk.toString("utf8");
    });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolveSpawn();
    }, 150);
    proc.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectSpawn(err);
    });
    proc.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolveSpawn();
      } else {
        rejectSpawn(
          new Error(
            stderrBuf.trim() ||
              `The sandboxed program exited immediately with code ${String(code)}.`,
          ),
        );
      }
    });
  });
}

/**
 * Starts the watchdog of one workspace (see `WORKSPACE_WATCHDOG_SCRIPT`). It holds nothing but
 * the read end of a pipe from this process, and acts when that closes.
 */
async function startWorkspaceWatchdog(
  socketDir: string,
  profileDir: string,
): Promise<ChildProcess> {
  const proc = spawn(
    "/bin/sh",
    ["-c", WORKSPACE_WATCHDOG_SCRIPT, "astra-workspace-watchdog", socketDir, profileDir],
    // Its own environment must not carry the workspace's runtime folder: that entry is how it
    // tells the workspace's processes from everything else, itself included.
    { env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "ignore", "ignore"], detached: true },
  );
  proc.stdin?.on("error", () => undefined);
  if (proc.stdin instanceof Socket) proc.stdin.unref();
  proc.unref();
  // A workspace nobody would clean up after a crash is not started at all.
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    proc.once("spawn", resolveSpawn);
    proc.once("error", (err) => {
      rejectSpawn(
        new Error(
          `The watchdog that cleans up an isolated workspace could not be started (${err.message}); no workspace was started.`,
        ),
      );
    });
  });
  proc.on("error", () => undefined);
  return proc;
}

function tellWatchdog(watchdog: ChildProcess | null, line: string): void {
  if (!watchdog?.stdin || watchdog.stdin.destroyed) return;
  watchdog.stdin.write(`${line}\n`);
}

/**
 * Names a process the workspace has just started to its watchdog, so that it is ended too if
 * this process dies. Without a start time there is no telling the process from a later one
 * with the same PID, and the watchdog is told nothing.
 */
function nameToWatchdog(watchdog: ChildProcess | null, proc: ChildProcess): void {
  if (proc.pid === undefined) return;
  const startTime = processStartTime(proc.pid);
  if (startTime !== null) tellWatchdog(watchdog, `pid=${proc.pid}:${startTime}`);
}

function dismissWatchdog(watchdog: ChildProcess | null): void {
  if (!watchdog) return;
  if (watchdog.exitCode === null && watchdog.signalCode === null) {
    try {
      watchdog.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
  watchdog.stdin?.destroy();
}

export class LinuxVirtualDisplayDriver implements WorkspaceDriver {
  readonly backend: WorkspaceBackend;
  private readonly execRunner: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  private readonly now: () => Date;

  constructor(options: {
    backend: "kwin-xwayland" | "kwin-wayland" | "xvfb" | "bwrap-headless";
    execRunner?: (
      program: string,
      args: readonly string[],
      options?: { env?: Record<string, string>; timeoutMs?: number },
    ) => Promise<{ stdout: string; stderr: string }>;
    now?: () => Date;
  }) {
    this.backend = options.backend;
    this.execRunner = options.execRunner ?? defaultExecRunner;
    this.now = options.now ?? (() => new Date());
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
    if (process.platform !== "linux") {
      throw new Error(`Linux virtual workspace backend "${this.backend}" requires Linux.`);
    }

    // Nothing is made on disk until the checks that can refuse are behind us.
    const profileDir = join(config.runtimeDir, config.id);
    const configHome = join(profileDir, "config");
    const dataHome = join(profileDir, "data");

    if (this.backend === "bwrap-headless") {
      if (this.execRunner === defaultExecRunner && !(await binaryExists("bwrap"))) {
        throw new Error("bwrap binary is not installed; failing closed instead of leaking to host.");
      }
      if (config.appCommand !== undefined || config.appArgs !== undefined) {
        assertValidAppCommand("bwrap-headless", config.appCommand, config.appArgs);
      }

      await mkdir(configHome, { recursive: true, mode: 0o700 });
      await mkdir(dataHome, { recursive: true, mode: 0o700 });
      const bwrapWorkDir = join(profileDir, "work");
      await mkdir(bwrapWorkDir, { recursive: true, mode: 0o700 });
      const bwrapArgs = buildWorkspaceSandboxArgs({ workDir: bwrapWorkDir, mounts: config.mounts });

      let bwrapProc: ChildProcess | null = null;
      try {
        if (config.appCommand && this.execRunner === defaultExecRunner) {
          await spawnSandboxedProgram(
            [...bwrapArgs, "--", config.appCommand, ...(config.appArgs ?? [])],
            { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
            (proc) => {
              bwrapProc = proc;
            },
          );
        } else if (config.appCommand) {
          await this.execRunner("bwrap", [...bwrapArgs, "--", config.appCommand, ...(config.appArgs ?? [])], {
            timeoutMs: 8000,
          });
        } else {
          await this.execRunner("bwrap", [...bwrapArgs, "--", "true"], { timeoutMs: 8000 });
        }
      } catch (err) {
        await terminateProcessGroup(bwrapProc);
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
        throw err;
      }

      const env: Record<string, string> = {
        AI_CHAN_NO_VIRTUAL_INPUT: "1",
        AI_CHAN_BWRAP_ARGS: JSON.stringify(bwrapArgs),
        XDG_CONFIG_HOME: configHome,
        XDG_DATA_HOME: dataHome,
      };
      return {
        backend: "bwrap-headless",
        profileDir,
        env,
        captureFrame: async () => {
          throw new Error(
            "Headless bwrap workspace has no virtual display; frame capture is unavailable without an isolated display.",
          );
        },
        sendInput: async () => {
          throw new Error(
            "Headless bwrap workspace has no virtual display; input injection is unavailable without an isolated display.",
          );
        },
        stop: async () => {
          await terminateProcessGroup(bwrapProc);
          await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
        },
      };
    }

    const wantsX = this.backend === "xvfb" || this.backend === "kwin-xwayland";
    const wantsKwin = this.backend === "kwin-xwayland" || this.backend === "kwin-wayland";
    const missing: string[] = [];
    for (const program of [
      ...(this.backend === "xvfb" ? ["Xvfb"] : []),
      ...(wantsKwin ? ["kwin_wayland"] : []),
      ...(this.backend === "kwin-xwayland" ? ["Xwayland"] : []),
      ...(wantsX ? ["python3"] : []),
    ]) {
      if (!(await binaryExists(program))) missing.push(program);
    }
    if (missing.length > 0) {
      throw new Error(
        `${missing.join(", ")} not installed; "${this.backend}" cannot start, and nothing is shown on the host display instead.`,
      );
    }
    if (config.appCommand !== undefined || config.appArgs !== undefined) {
      assertValidAppCommand(this.backend, config.appCommand, config.appArgs);
      if (!wantsX) {
        throw new Error(
          `"${this.backend}" cannot start a program for you: it has no isolated X display to give it.`,
        );
      }
      if (!(await binaryExists("bwrap"))) {
        throw new WorkspaceProgramError(
          "bwrap is not installed; a program is only started in the workspace inside a bubblewrap sandbox, so none was started.",
        );
      }
    }

    const socketDir = await allocateShortSocketDir(config.id);
    const marker = workspaceProcessMarker(socketDir);
    const waylandSocket = `wl-${randomBytes(4).toString("hex")}`;
    if (!WAYLAND_SOCKET_RE.test(waylandSocket)) {
      throw new Error(`Invalid Wayland socket name "${waylandSocket}".`);
    }

    // What the display server and its helpers run with. Nothing of the host's session is in
    // it: no DISPLAY, no WAYLAND_DISPLAY, no session bus, and a runtime folder of its own. The
    // system bus is the machine's, at the address the caller was given where it was given one.
    const systemBus = process.env["DBUS_SYSTEM_BUS_ADDRESS"];
    const serverEnv: Record<string, string> = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: profileDir,
      XDG_RUNTIME_DIR: socketDir,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: dataHome,
      AI_CHAN_NO_VIRTUAL_INPUT: "1",
      ...(systemBus ? { DBUS_SYSTEM_BUS_ADDRESS: systemBus } : {}),
    };

    /** Everything started here, in start order; stopped in reverse. */
    const servers: ChildProcess[] = [];
    let appProc: ChildProcess | null = null;
    let displayNumber: number | null = null;
    let atSpiBusAddress: string | undefined;
    let stopping: Promise<void> | null = null;
    // First of all, so that even a crash half-way through starting leaves nothing behind.
    let watchdog: ChildProcess;
    try {
      watchdog = await startWorkspaceWatchdog(socketDir, profileDir);
    } catch (err) {
      await rm(socketDir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }

    const cleanup = (): Promise<void> => {
      stopping ??= (async () => {
        await terminateProcessGroup(appProc);
        for (const proc of [...servers].reverse()) {
          await terminateProcessGroup(proc);
        }
        // Whatever the display server or the session bus started on their own.
        await endProcessesByEnvEntry(marker);
        if (displayNumber !== null) await removeStaleXDisplayFiles(displayNumber);
        await unmountPortalDocIfPresent(socketDir);
        await rm(socketDir, { recursive: true, force: true }).catch(() => undefined);
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
        // Last: up to here the watchdog would still finish the job if this process died.
        dismissWatchdog(watchdog);
      })();
      return stopping;
    };

    try {
      await mkdir(configHome, { recursive: true, mode: 0o700 });
      await mkdir(dataHome, { recursive: true, mode: 0o700 });
      const xauthorityPath = join(socketDir, "Xauthority");
      const startXServer = async (
        program: "Xvfb" | "Xwayland",
        args: readonly string[],
        env: Record<string, string>,
      ): Promise<number> => {
        await writeFile(xauthorityPath, buildXauthorityFile(randomBytes(16)), {
          mode: 0o600,
          flag: "wx",
        });
        // `-displayfd`: the server picks a free display number and reports it once it accepts
        // clients. `-auth` without `-ac`: only holders of the cookie get in.
        const proc = spawn(
          program,
          [...args, "-displayfd", "3", "-auth", xauthorityPath, "-nolisten", "tcp", "-noreset"],
          { env, stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true },
        );
        servers.push(proc);
        nameToWatchdog(watchdog, proc);
        proc.unref();
        const report = proc.stdio[3] as Readable;
        try {
          const number = await readDisplayNumber(report, proc, 10_000);
          if (!DISPLAY_RE.test(`:${number}`)) throw new Error("Invalid X display.");
          displayNumber = number;
          tellWatchdog(watchdog, `display=${number}`);
          return number;
        } finally {
          report.destroy();
        }
      };

      let sessionBusAddress: string | undefined;
      let waylandDisplay: string | undefined;
      if (this.backend === "xvfb") {
        await startXServer(
          "Xvfb",
          ["-screen", "0", `${config.width}x${config.height}x24`],
          serverEnv,
        );
      } else {
        const kwinEnv: Record<string, string> = { ...serverEnv, QT_QPA_PLATFORM: "wayland" };
        // Start isolated D-Bus session bus if dbus-daemon is available so we never touch host D-Bus.
        if (await binaryExists("dbus-daemon")) {
          sessionBusAddress = await new Promise<string>((resolveBus, rejectBus) => {
            const proc = spawn(
              "dbus-daemon",
              ["--session", "--nofork", "--nopidfile", "--print-address=1"],
              { env: kwinEnv, stdio: ["ignore", "pipe", "ignore"], detached: true },
            );
            servers.push(proc);
            nameToWatchdog(watchdog, proc);
            proc.unref();
            let buf = "";
            const timer = setTimeout(() => rejectBus(new Error("Timed out starting isolated dbus-daemon.")), 4000);
            proc.stdout.on("data", (chunk: Buffer) => {
              buf += chunk.toString("utf8");
              const line = buf.split("\n")[0]?.trim();
              if (line) {
                clearTimeout(timer);
                resolveBus(line);
              }
            });
            proc.once("error", (err) => {
              clearTimeout(timer);
              rejectBus(err);
            });
          });
          kwinEnv["DBUS_SESSION_BUS_ADDRESS"] = sessionBusAddress;
        }

        const kwinProc = spawn(
          "kwin_wayland",
          [
            "--virtual",
            "--no-lockscreen",
            "--no-global-shortcuts",
            "--no-kactivities",
            "--socket",
            waylandSocket,
            "--width",
            String(config.width),
            "--height",
            String(config.height),
          ],
          { env: kwinEnv, stdio: "ignore", detached: true },
        );
        servers.push(kwinProc);
        nameToWatchdog(watchdog, kwinProc);
        kwinProc.unref();
        await waitForFile(join(socketDir, waylandSocket), 6000, kwinProc);
        kwinEnv["WAYLAND_DISPLAY"] = waylandSocket;

        if (sessionBusAddress && (await binaryExists("dbus-update-activation-environment"))) {
          await this.execRunner(
            "dbus-update-activation-environment",
            ["WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"],
            { env: kwinEnv, timeoutMs: 3000 },
          ).catch(() => undefined);
        }

        if (existsSync("/usr/lib/at-spi2-registryd")) {
          const atSpiProc = spawn("/usr/lib/at-spi2-registryd", [], {
            env: kwinEnv,
            stdio: "ignore",
            detached: true,
          });
          servers.push(atSpiProc);
          nameToWatchdog(watchdog, atSpiProc);
          atSpiProc.on("error", () => undefined);
          atSpiProc.unref();
          atSpiBusAddress = sessionBusAddress;
        }

        if (this.backend === "kwin-xwayland") {
          // One X screen shown as a single window of the nested KWin. Programs in the
          // workspace are clients of this X display, not of the nested Wayland one.
          await startXServer(
            "Xwayland",
            ["-geometry", `${config.width}x${config.height}`],
            kwinEnv,
          );
        } else {
          waylandDisplay = waylandSocket;
        }
      }

      // What a program shown in the workspace runs with. On an X backend it is told to use X
      // and is not given the nested Wayland socket: the picture and the input are the X
      // display's, so a window drawn anywhere else could be neither watched nor worked.
      const appEnv: Record<string, string> = {
        ...serverEnv,
        ...(sessionBusAddress ? { DBUS_SESSION_BUS_ADDRESS: sessionBusAddress } : {}),
        ...(displayNumber !== null
          ? {
              DISPLAY: `:${displayNumber}`,
              XAUTHORITY: xauthorityPath,
              QT_QPA_PLATFORM: "xcb",
              GDK_BACKEND: "x11",
            }
          : {
              QT_QPA_PLATFORM: "wayland",
              ...(waylandDisplay ? { WAYLAND_DISPLAY: waylandDisplay } : {}),
            }),
      };

      // A program in the workspace may resize the display it was given. Twice the size the
      // workspace was made with is read; anything beyond is refused unread.
      const maxFramePixels = Math.min(MAX_X_IMAGE_PIXELS, 2 * config.width * config.height);
      const captureFrame = async (): Promise<WorkspaceFrame> => {
        if (displayNumber !== null) {
          // In the runtime folder, which is memory-backed on most systems, and gone again at
          // once: the picture of the workspace is not left on disk.
          const rawFile = join(socketDir, `frame-${randomBytes(6).toString("hex")}.raw`);
          try {
            const { stdout } = await this.execRunner(
              "python3",
              ["-I", "-c", X_CAPTURE_PYTHON_SCRIPT, rawFile, String(maxFramePixels)],
              { env: appEnv, timeoutMs: 8000 },
            );
            let header;
            try {
              header = XImageHeaderSchema.parse(JSON.parse(stdout.trim()));
            } catch {
              throw new Error("The isolated display returned a picture that could not be read.");
            }
            if (header.width * header.height > maxFramePixels) {
              throw new Error("The isolated display returned a larger picture than it may.");
            }
            const png = await encodeXImageAsPng(header, await readFile(rawFile));
            return {
              mimeType: "image/png",
              base64: png.toString("base64"),
              width: header.width,
              height: header.height,
              capturedAt: this.now().toISOString(),
            };
          } finally {
            await rm(rawFile, { force: true }).catch(() => undefined);
          }
        }
        if (waylandDisplay && (await binaryExists("spectacle"))) {
          const outFile = join(socketDir, `spectacle-${randomBytes(6).toString("hex")}.png`);
          try {
            await this.execRunner("spectacle", ["-b", "-n", "-f", "-o", outFile], {
              env: appEnv,
              timeoutMs: 8000,
            });
            const bytes = await readFile(outFile);
            return {
              mimeType: "image/png",
              base64: bytes.toString("base64"),
              width: config.width,
              height: config.height,
              capturedAt: this.now().toISOString(),
            };
          } finally {
            await rm(outFile, { force: true }).catch(() => undefined);
          }
        }
        throw new Error(`No isolated frame capture tool available for backend "${this.backend}".`);
      };

      const sendInput = async (event: WorkspaceInputEvent): Promise<void> => {
        if (displayNumber === null) {
          throw new Error(
            `Isolated input injection requires Xwayland/Xvfb display; backend "${this.backend}" has no isolated X display.`,
          );
        }
        const script = buildIsolatedInputPythonScript(event, config.width, config.height);
        await this.execRunner("python3", ["-I", "-c", script], {
          env: appEnv,
          timeoutMs: 4000,
        });
      };

      if (config.appCommand !== undefined && displayNumber !== null) {
        const workDir = join(profileDir, "work");
        await mkdir(workDir, { recursive: true, mode: 0o700 });
        const sandboxArgs = buildWorkspaceSandboxArgs({
          workDir,
          mounts: config.mounts,
          xDisplay: { number: displayNumber, xauthorityPath },
        });
        const appCommand = config.appCommand;
        await spawnSandboxedProgram(
          [...sandboxArgs, "--", appCommand, ...(config.appArgs ?? [])],
          // bwrap itself carries the workspace's runtime folder, so stopping finds it; the
          // program inside gets only what the sandbox arguments set.
          { PATH: serverEnv["PATH"] ?? "/usr/bin:/bin", XDG_RUNTIME_DIR: socketDir },
          (proc) => {
            appProc = proc;
            nameToWatchdog(watchdog, proc);
          },
        ).catch((err: unknown) => {
          const why = (err instanceof Error ? err.message : String(err)).slice(0, 300);
          throw new WorkspaceProgramError(
            `"${appCommand.slice(0, 120)}" could not be started in the workspace: ${why}`,
          );
        });
      }

      return {
        backend: this.backend,
        ...(displayNumber !== null ? { display: `:${displayNumber}` } : {}),
        ...(waylandDisplay ? { waylandDisplay } : {}),
        ...(atSpiBusAddress ? { atSpiBusAddress } : {}),
        socketDir,
        profileDir,
        env: appEnv,
        captureFrame,
        sendInput,
        stop: cleanup,
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  }
}

export class WindowsWorkspaceDriver implements WorkspaceDriver {
  readonly backend: WorkspaceBackend;
  private readonly execRunner: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Where `SystemRoot` is read from, for Windows' own PowerShell; by default this process's. */
  private readonly hostEnv: NodeJS.ProcessEnv;

  constructor(options: {
    backend: "win-desktop" | "win-sandbox";
    execRunner?: (
      program: string,
      args: readonly string[],
      options?: { env?: Record<string, string>; timeoutMs?: number },
    ) => Promise<{ stdout: string; stderr: string }>;
    env?: NodeJS.ProcessEnv;
  }) {
    this.backend = options.backend;
    this.execRunner = options.execRunner ?? defaultExecRunner;
    this.hostEnv = options.env ?? process.env;
  }

  async start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
    mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
  }): Promise<WorkspaceDriverHandle> {
    if (process.platform !== "win32" && this.execRunner === defaultExecRunner) {
      throw new Error(`Windows backend "${this.backend}" requires Windows.`);
    }
    const profileDir = join(config.runtimeDir, config.id);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const env: Record<string, string> = {
      AI_CHAN_NO_VIRTUAL_INPUT: "1",
      AI_CHAN_WIN_BACKEND: this.backend,
    };
    if (this.backend === "win-sandbox") {
      const xml = generateWindowsSandboxConfig({
        repoPath: config.mounts[0]?.hostPath ?? profileDir,
        readOnly: true,
        memoryMb: 4096,
      });
      env["AI_CHAN_WSB_XML"] = xml;
    } else {
      const psScript = generateSecondaryDesktopScript({
        desktopName: `AstraIsolated_${config.id.replace(/[^a-zA-Z0-9_]/g, "_")}`,
        testCommand: "Write-Output 'ready'",
      });
      const b64 = Buffer.from(psScript, "utf16le").toString("base64");
      // Windows' own PowerShell by full path, never a "powershell.exe" looked up on PATH.
      let powershell: string;
      try {
        powershell = windowsSystemProgram("powershell.exe", this.hostEnv);
      } catch (error) {
        throw new Error(
          `The "${this.backend}" workspace is unavailable. ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      await this.execRunner(powershell, ["-NoProfile", "-EncodedCommand", b64], {
        env,
        timeoutMs: 10_000,
      });
    }
    const backend = this.backend;
    return {
      backend,
      profileDir,
      env,
      // This backend checks that a second desktop or a sandbox configuration can be made. It
      // keeps no desktop open, so there is no picture to show and nowhere for input to go.
      captureFrame: async () => {
        throw new Error(
          `"${backend}" has no display of its own; there is no picture of it to show.`,
        );
      },
      sendInput: async () => {
        throw new Error(`"${backend}" has no display of its own; input cannot be sent to it.`);
      },
      stop: async () => {
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
}

export class MacOsWorkspaceDriver implements WorkspaceDriver {
  readonly backend: WorkspaceBackend = "macos-sandbox";
  private readonly execRunner: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;

  constructor(
    options: {
      execRunner?: (
        program: string,
        args: readonly string[],
        options?: { env?: Record<string, string>; timeoutMs?: number },
      ) => Promise<{ stdout: string; stderr: string }>;
    } = {},
  ) {
    this.execRunner = options.execRunner ?? defaultExecRunner;
  }

  async start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
  }): Promise<WorkspaceDriverHandle> {
    if (process.platform !== "darwin" && this.execRunner === defaultExecRunner) {
      throw new Error('macOS backend "macos-sandbox" requires macOS.');
    }
    const profileDir = join(config.runtimeDir, config.id);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const seatbeltProfile = [
      "(version 1)",
      "(deny default)",
      "(allow process-exec process-fork)",
      `(allow file-read* file-write* (subpath ${JSON.stringify(profileDir)}))`,
    ].join("\n");
    await this.execRunner("sandbox-exec", ["-p", seatbeltProfile, "/usr/bin/true"], {
      timeoutMs: 5000,
    });
    return {
      backend: "macos-sandbox",
      profileDir,
      env: { AI_CHAN_NO_VIRTUAL_INPUT: "1", AI_CHAN_MACOS_SEATBELT: "1" },
      // This backend checks that a sandbox profile is accepted. It opens no display, so there
      // is no picture to show and nowhere for input to go.
      captureFrame: async () => {
        throw new Error(
          '"macos-sandbox" has no display of its own; there is no picture of it to show.',
        );
      },
      sendInput: async () => {
        throw new Error('"macos-sandbox" has no display of its own; input cannot be sent to it.');
      },
      stop: async () => {
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
}

interface InternalWorkspaceEntry {
  info: IsolatedWorkspaceInfo;
  handle: WorkspaceDriverHandle;
  lastFrame?: WorkspaceFrame;
}

export class IsolatedWorkspaceManager {
  private readonly runtimeDir: string;
  private readonly workspaceDir: string;
  private readonly dataDir?: string;
  private readonly homeDir: string;
  private readonly defaultBackend?: SelectableWorkspaceBackend;
  private readonly explicitDriver?: WorkspaceDriver;
  private readonly hostProbe: WorkspaceHostProbe;
  private readonly driverFactory?: (backend: SelectableWorkspaceBackend) => WorkspaceDriver;
  private readonly execRunner?: IsolatedWorkspaceManagerOptions["execRunner"];
  private readonly preservePendingWorktreesOnDispose: boolean;
  private readonly now: () => Date;
  private readonly workspaces = new Map<string, InternalWorkspaceEntry>();
  private readonly pendingCreates = new Map<string, Promise<IsolatedWorkspaceInfo>>();
  private readonly controlListeners = new Set<WorkspaceControlListener>();
  private readonly gitWorktrees: MissionWorktreeManager;
  private disposed = false;

  constructor(options: IsolatedWorkspaceManagerOptions) {
    // Checked at run time too: the tests and the contract probes reach this without types.
    const runtimeDir: unknown = (options as { runtimeDir?: unknown } | undefined)?.runtimeDir;
    if (typeof runtimeDir !== "string" || !isAbsolute(runtimeDir)) {
      throw new Error(
        "IsolatedWorkspaceManager needs runtimeDir, an absolute path: where workspaces keep their folders is the caller's decision.",
      );
    }
    if (
      options.defaultBackend !== undefined &&
      !isSelectableWorkspaceBackend(options.defaultBackend)
    ) {
      throw new Error(
        `Unknown or unavailable isolated workspace backend "${String(options.defaultBackend)}".`,
      );
    }
    this.runtimeDir = runtimeDir;
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.dataDir = options.dataDir;
    this.homeDir = options.homeDir ?? homedir();
    this.defaultBackend = options.defaultBackend;
    this.explicitDriver = options.driver;
    this.hostProbe = options.hostProbe ?? createWorkspaceHostProbe();
    this.driverFactory = options.driverFactory;
    this.execRunner = options.execRunner;
    this.preservePendingWorktreesOnDispose = options.preservePendingWorktreesOnDispose === true;
    this.now = options.now ?? (() => new Date());
    this.gitWorktrees = new MissionWorktreeManager({
      runtimeDir: this.runtimeDir,
      ...(this.dataDir ? { dataDir: this.dataDir } : {}),
      homeDir: this.homeDir,
      now: this.now,
      ...(options.gitExec ? { gitExec: options.gitExec } : {}),
      ...(options.worktreeApprovalSecret ? { approvalSecret: options.worktreeApprovalSecret } : {}),
      ...(options.platform ? { platform: options.platform } : {}),
    });
  }

  onControlChange(listener: WorkspaceControlListener): () => void {
    this.controlListeners.add(listener);
    return () => {
      this.controlListeners.delete(listener);
    };
  }

  private emitControlChange(info: IsolatedWorkspaceInfo): void {
    for (const listener of this.controlListeners) {
      try {
        listener({
          workspaceId: info.id,
          state: info.state,
          control: info.control,
          status: info.status,
        });
      } catch {
        // listener errors must not break state transitions
      }
    }
  }

  private async validateMounts(
    mounts: readonly (string | WorkspaceMountSpec)[] | undefined,
  ): Promise<{ hostPath: string; containerPath: string; readOnly: boolean }[]> {
    if (mounts === undefined) return [];
    if (!Array.isArray(mounts)) {
      throw new Error("Invalid mounts specification: expected an array.");
    }
    if (mounts.length === 0) return [];
    const privateDirs: string[] = [this.runtimeDir];
    if (this.dataDir) privateDirs.push(this.dataDir);
    const xdgData = process.env["XDG_DATA_HOME"];
    if (xdgData) privateDirs.push(join(xdgData, "astra-navi"), join(xdgData, "ai-chan"));

    const ctx: PolicyContext = {
      workspace: this.workspaceDir,
      home: this.homeDir,
      privateDirs,
    };

    const resolved: { hostPath: string; containerPath: string; readOnly: boolean }[] = [];
    const usedContainerPaths = new Set<string>();
    const symlinkAnchors = new Set(
      ["/", this.homeDir, this.workspaceDir, this.runtimeDir, tmpdir()].map((p) => resolve(p)),
    );

    for (let idx = 0; idx < mounts.length; idx += 1) {
      const rawEntry = mounts[idx];
      if (
        !rawEntry ||
        (typeof rawEntry !== "string" && (typeof rawEntry !== "object" || Array.isArray(rawEntry)))
      ) {
        throw new Error("Invalid mount entry.");
      }
      const spec: WorkspaceMountSpec =
        typeof rawEntry === "string" ? { hostPath: rawEntry, readOnly: true } : rawEntry;
      const rawPath = spec.hostPath;
      if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
        throw new Error("Invalid mount path.");
      }
      const expanded =
        rawPath === "~"
          ? this.homeDir
          : rawPath.startsWith("~/")
            ? join(this.homeDir, rawPath.slice(2))
            : rawPath;
      const abs = resolve(this.workspaceDir, expanded);
      const st = await lstat(abs).catch(() => null);
      if (st?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(abs))) {
        throw new Error(`Refused symlink mount "${rawPath}".`);
      }
      let cur = dirname(abs);
      while (cur && !symlinkAnchors.has(cur) && cur !== dirname(cur)) {
        const parentSt = await lstat(cur).catch(() => null);
        if (parentSt?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) {
          throw new Error(`Refused symlink mount component "${cur}" in "${rawPath}".`);
        }
        cur = dirname(cur);
      }

      const canon = await canonical(abs);
      if (
        isSensitivePath(abs) ||
        isSensitivePath(canon) ||
        isPrivatePath(abs, ctx) ||
        isPrivatePath(canon, ctx) ||
        isBroadPath(abs, this.homeDir) ||
        isBroadPath(canon, this.homeDir)
      ) {
        throw new Error(
          `Host-path isolation refused mounting private/sensitive/broad path "${rawPath}" into isolated workspace.`,
        );
      }
      const containerPath = validateContainerPath(spec.containerPath ?? `/mounts/m${idx}`);
      if (usedContainerPaths.has(containerPath)) {
        throw new Error(`Duplicate container mount path "${containerPath}".`);
      }
      usedContainerPaths.add(containerPath);
      resolved.push({
        hostPath: canon,
        containerPath,
        readOnly: spec.readOnly ?? true,
      });
    }
    return resolved;
  }

  private driverFor(backend: SelectableWorkspaceBackend): WorkspaceDriver {
    if (this.driverFactory) return this.driverFactory(backend);
    switch (backend) {
      case "kwin-xwayland":
      case "kwin-wayland":
      case "xvfb":
      case "bwrap-headless":
        return new LinuxVirtualDisplayDriver({
          backend,
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
          now: this.now,
        });
      case "windows-agent-workspace":
        return new WindowsAgentWorkspaceDriver({
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
          platform: this.hostProbe.platform,
        });
      case "windows-constrained":
        return new WindowsConstrainedWorkspaceDriver({
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
          platform: this.hostProbe.platform,
        });
      case "win-desktop":
      case "win-sandbox":
        return new WindowsWorkspaceDriver({
          backend,
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
        });
      case "macos-sandbox":
        return new MacOsWorkspaceDriver({
          ...(this.execRunner ? { execRunner: this.execRunner } : {}),
        });
    }
  }

  /**
   * Whether a workspace can be had here without naming a backend, which backend it would be,
   * and if not, why and what to install. Asks the host now; starts nothing.
   */
  async availability(): Promise<WorkspaceAvailability> {
    return describeWorkspaceAvailability(this.hostProbe);
  }

  /** Honest cross-OS capability and isolation summary for UI, RPC, and diagnostics. */
  async crossOsBackendsSummary(
    agentWorkspaceProbe?: AgentWorkspaceProbeStatus | null,
  ): Promise<IsolatedWorkspaceSummaryView> {
    return describeCrossOsWorkspaceSummary(this.hostProbe, agentWorkspaceProbe);
  }

  /**
   * Starts the workspace on the backend that was asked for. With none asked for, on the first
   * real backend the host can run that does start. There is no stand-in at the end of that
   * list: when nothing real starts, this throws and no workspace exists.
   */
  private async startOnBackend(
    backendRaw: string | undefined,
    config: Parameters<WorkspaceDriver["start"]>[0],
  ): Promise<WorkspaceDriverHandle> {
    if (
      this.explicitDriver &&
      (backendRaw === undefined || backendRaw === this.explicitDriver.backend)
    ) {
      return this.explicitDriver.start(config);
    }
    if (backendRaw !== undefined && !isSelectableWorkspaceBackend(backendRaw)) {
      throw new Error(
        `Unknown or unavailable isolated workspace backend "${backendRaw}". Refusing fallback to host display.`,
      );
    }
    const named = backendRaw ?? this.defaultBackend;
    if (named !== undefined) {
      // Asked of the host first, so the refusal says what the backend needs. Not when a test
      // has put its own runner or drivers in place of the host's programs.
      if (this.execRunner === undefined && this.driverFactory === undefined) {
        const check = await checkWorkspaceBackend(named, this.hostProbe);
        if (!check.usable) {
          throw new Error(
            `The isolated workspace backend "${named}" is not available on this system: ${check.reason}.`,
          );
        }
      }
      return this.driverFor(named).start(config);
    }

    // A program that could never be started is refused once, here, not once per backend.
    if (config.appCommand !== undefined || config.appArgs !== undefined) {
      assertValidAppCommand("an isolated", config.appCommand, config.appArgs);
    }
    const availability = await describeWorkspaceAvailability(this.hostProbe);
    const failures: { backend: SelectableWorkspaceBackend; error: string }[] = [];
    for (const backend of availability.candidates) {
      if (this.disposed) {
        throw new Error("IsolatedWorkspaceManager is disposed.");
      }
      try {
        return await this.driverFor(backend).start(config);
      } catch (error) {
        // The display was not the trouble: the next backend would only run the program again.
        if (error instanceof WorkspaceProgramError) throw error;
        failures.push({
          backend,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
        });
      }
    }
    throw new WorkspaceUnavailableError(availability, failures);
  }

  async create(options: CreateWorkspaceOptions = {}): Promise<IsolatedWorkspaceInfo> {
    if (this.disposed) {
      throw new Error("IsolatedWorkspaceManager is disposed.");
    }
    const id = options.id?.trim() || `ws-${randomUUID().slice(0, 8)}`;
    if (!WORKSPACE_ID_RE.test(id)) {
      throw new Error(`Invalid workspace id "${id}".`);
    }
    const existing = this.workspaces.get(id);
    if (existing && existing.info.state !== "stopped") {
      throw new Error(`Workspace "${id}" already exists.`);
    }
    if (this.pendingCreates.has(id)) {
      throw new Error(`Workspace "${id}" creation is already in progress.`);
    }

    const createPromise = (async (): Promise<IsolatedWorkspaceInfo> => {
      const name = (options.name ?? id).replace(/\s+/g, " ").trim().slice(0, 100) || id;
      const width = clampDimension(options.width, 1280, 320, 3840);
      const height = clampDimension(options.height, 720, 240, 2160);
      const mounts = await this.validateMounts(options.mounts);
      if (this.disposed) {
        throw new Error("IsolatedWorkspaceManager is disposed.");
      }
      await mkdir(this.runtimeDir, { recursive: true, mode: 0o700 });
      const handle = await this.startOnBackend(options.backend, {
        id,
        name,
        width,
        height,
        runtimeDir: this.runtimeDir,
        mounts,
        ...(options.appCommand ? { appCommand: options.appCommand } : {}),
        ...(options.appArgs ? { appArgs: options.appArgs } : {}),
      });
      if (this.disposed) {
        await handle.stop().catch(() => undefined);
        throw new Error("IsolatedWorkspaceManager is disposed.");
      }

      const ts = this.now().toISOString();
      const cap = describeWorkspaceBackendCapability(handle.backend, true);
      const info: IsolatedWorkspaceInfo = {
        id,
        name,
        backend: handle.backend,
        isolationLevel: cap.isolationLevel,
        isolationNote: `${cap.summary} ${cap.honestLimitation}`,
        status: "ready",
        state: "running_isolated",
        control: "agent_control",
        ...(handle.display ? { display: handle.display } : {}),
        ...(handle.waylandDisplay ? { waylandDisplay: handle.waylandDisplay } : {}),
        ...(handle.atSpiBusAddress ? { atSpiBusAddress: handle.atSpiBusAddress } : {}),
        ...(handle.socketDir ? { socketDir: handle.socketDir } : {}),
        profileDir: handle.profileDir,
        width,
        height,
        mounts,
        env: { ...handle.env, AI_CHAN_NO_VIRTUAL_INPUT: "1" },
        createdAt: ts,
        updatedAt: ts,
      };
      this.workspaces.set(id, { info, handle });
      this.emitControlChange(info);
      return structuredClone(info);
    })();

    this.pendingCreates.set(id, createPromise);
    try {
      return await createPromise;
    } finally {
      this.pendingCreates.delete(id);
    }
  }

  getControlSync(id: string): WorkspaceControl | undefined {
    return this.workspaces.get(id)?.info.control;
  }

  async list(options: { includeStopped?: boolean } = {}): Promise<IsolatedWorkspaceInfo[]> {
    return this.listSync(options);
  }

  listSync(options: { includeStopped?: boolean } = {}): IsolatedWorkspaceInfo[] {
    const out: IsolatedWorkspaceInfo[] = [];
    for (const entry of this.workspaces.values()) {
      if (!options.includeStopped && entry.info.state === "stopped") continue;
      out.push(structuredClone(entry.info));
    }
    return out;
  }

  async get(id: string): Promise<IsolatedWorkspaceInfo | undefined> {
    const entry = this.workspaces.get(id);
    return entry ? structuredClone(entry.info) : undefined;
  }

  private requireActiveEntry(id: string): InternalWorkspaceEntry {
    const entry = this.workspaces.get(id);
    if (!entry) {
      throw new Error(`Unknown isolated workspace "${id}".`);
    }
    if (entry.info.state === "stopped") {
      throw new Error(`Isolated workspace "${id}" is already stopped.`);
    }
    return entry;
  }

  async watch(id: string): Promise<IsolatedWorkspaceInfo> {
    const entry = this.requireActiveEntry(id);
    if (entry.info.state === "user_takeover") {
      throw new Error(
        `Workspace "${id}" is in user_takeover state; call handback() before returning to watch().`,
      );
    }
    entry.info.state = "user_watching";
    entry.info.status = "running";
    entry.info.control = "agent_control";
    entry.info.updatedAt = this.now().toISOString();
    this.emitControlChange(entry.info);
    return structuredClone(entry.info);
  }

  async takeover(id: string): Promise<IsolatedWorkspaceInfo> {
    const entry = this.requireActiveEntry(id);
    if (entry.info.state === "user_takeover" || entry.info.control === "user_control") {
      throw new Error(`Workspace "${id}" is already in user_takeover / user_control state.`);
    }
    entry.info.state = "user_takeover";
    entry.info.control = "user_control";
    entry.info.status = "running";
    entry.info.updatedAt = this.now().toISOString();
    this.emitControlChange(entry.info);
    return structuredClone(entry.info);
  }

  async handback(id: string): Promise<IsolatedWorkspaceInfo> {
    const entry = this.requireActiveEntry(id);
    if (entry.info.state !== "user_takeover" || entry.info.control !== "user_control") {
      throw new Error(
        `Workspace "${id}" cannot handback from state "${entry.info.state}" (must be in user_takeover).`,
      );
    }
    entry.info.state = "handed_back";
    entry.info.control = "agent_control";
    entry.info.status = "ready";
    entry.info.updatedAt = this.now().toISOString();
    this.emitControlChange(entry.info);
    return structuredClone(entry.info);
  }

  async captureFrame(id: string): Promise<WorkspaceFrame> {
    const entry = this.requireActiveEntry(id);
    const frame = await entry.handle.captureFrame();
    entry.lastFrame = frame;
    return { ...frame };
  }

  async sendInput(id: string, event: WorkspaceInputEvent): Promise<void> {
    const entry = this.requireActiveEntry(id);
    const validated = WorkspaceInputEventSchema.parse(event);
    const source = validated.source ?? "user";
    if (source === "user" && entry.info.control !== "user_control") {
      throw new Error(
        `User input rejected for workspace "${id}": call takeover() to acquire user_control first.`,
      );
    }
    if (source === "agent" && entry.info.control !== "agent_control") {
      throw new Error(
        `Agent input rejected for workspace "${id}": workspace is currently under user_control.`,
      );
    }
    await entry.handle.sendInput(validated);
  }

  async stop(id: string): Promise<IsolatedWorkspaceInfo> {
    const entry = this.workspaces.get(id);
    if (!entry) {
      throw new Error(`Unknown isolated workspace "${id}".`);
    }
    if (entry.info.state !== "stopped") {
      await entry.handle.stop().catch(() => undefined);
      entry.info.state = "stopped";
      entry.info.status = "stopped";
      entry.info.control = "none";
      entry.info.updatedAt = this.now().toISOString();
      this.emitControlChange(entry.info);
    }
    return structuredClone(entry.info);
  }

  // ---------- SA-7a Isolated Git Worktrees for Missions 2.0 ----------

  /**
   * Creates an isolated git worktree (`git worktree add -b astra/mission-<id> <path> <baseRef>`)
   * strictly via `execFile("git", ...)` outside the repository source tree.
   */
  async createWorktree(options: CreateMissionWorktreeOptions): Promise<MissionWorktreeInfo> {
    if (this.disposed) {
      throw new Error("IsolatedWorkspaceManager is disposed.");
    }
    return this.gitWorktrees.createWorktree(options);
  }

  getWorktree(missionId: string): MissionWorktreeInfo | undefined {
    return this.gitWorktrees.getWorktree(missionId);
  }

  listWorktrees(options: { includeCleaned?: boolean } = {}): MissionWorktreeInfo[] {
    return this.gitWorktrees.listWorktrees(options);
  }

  /** Re-registers a persisted active worktree after restart when its directory still exists. */
  async restoreWorktree(
    info: Omit<MissionWorktreeInfo, "baseCommit"> & { baseCommit?: string },
  ): Promise<boolean> {
    if (this.disposed) return false;
    return this.gitWorktrees.restoreWorktree(info);
  }

  /** Inspects diffstat + unified diff preview for an active mission worktree. */
  async inspectWorktreeDiff(missionId: string): Promise<WorktreeDiffPreview> {
    return this.gitWorktrees.inspectWorktreeDiff(missionId);
  }

  /** Mints a single-use, diff-bound `pcOnly` local-console owner approval token for merging. */
  async issuePcOnlyMergeApproval(
    missionId: string,
    options: IssuePcOnlyMergeApprovalOptions,
  ): Promise<PcOnlyMergeApprovalToken> {
    if (this.disposed) {
      throw new Error("IsolatedWorkspaceManager is disposed.");
    }
    return this.gitWorktrees.issuePcOnlyMergeApproval(missionId, options);
  }

  /**
   * Merges an isolated mission worktree into its base branch ONLY with a valid `pcOnly`
   * local-console approval token; blocked on `away`, `remote`, `handsOff`, or any taint.
   */
  async mergeWorktreeIntoBase(
    missionId: string,
    request: WorktreeMergeRequest = {},
  ): Promise<WorktreeMergeResult> {
    if (this.disposed) {
      return {
        ok: false,
        merged: false,
        missionId,
        blockedBy: "not_active",
        reason: "IsolatedWorkspaceManager is disposed.",
      };
    }
    return this.gitWorktrees.mergeWorktreeIntoBase(missionId, request);
  }

  /** Removes a mission worktree (`git worktree remove --force`) and deletes its temp branch. */
  async cleanupWorktree(
    missionId: string,
    options: WorktreeCleanupOptions = {},
  ): Promise<WorktreeCleanupResult> {
    return this.gitWorktrees.cleanupWorktree(missionId, options);
  }

  /** Removes all active mission worktrees (e.g. on `handsOff` kill switch or shutdown). */
  async cleanupAllWorktrees(reason = "handsOff"): Promise<WorktreeCleanupResult[]> {
    return this.gitWorktrees.cleanupAllWorktrees(reason);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.pendingCreates.size > 0) {
      await Promise.allSettled([...this.pendingCreates.values()]);
    }
    const ids = [...this.workspaces.keys()];
    for (const id of ids) {
      await this.stop(id).catch(() => undefined);
    }
    this.workspaces.clear();
    if (!this.preservePendingWorktreesOnDispose) {
      await this.gitWorktrees.cleanupAllWorktrees("dispose").catch(() => undefined);
    }
  }
}

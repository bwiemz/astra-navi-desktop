import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { z } from "zod";
import type { PolicyContext } from "./permissions.ts";
import { generateSecondaryDesktopScript, generateWindowsSandboxConfig } from "./platform/winSandbox.ts";
import {
  canonical,
  isBroadPath,
  isDarwinRootSystemSymlink,
  isPrivatePath,
  isSensitivePath,
} from "./riskRules.ts";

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

export const KNOWN_WORKSPACE_BACKENDS = [
  "kwin-xwayland",
  "kwin-wayland",
  "xvfb",
  "bwrap-headless",
  "win-desktop",
  "win-sandbox",
  "macos-sandbox",
  "virtual",
] as const;

export type WorkspaceBackend = (typeof KNOWN_WORKSPACE_BACKENDS)[number];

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
  runtimeDir?: string;
  workspaceDir?: string;
  dataDir?: string;
  homeDir?: string;
  defaultBackend?: WorkspaceBackend;
  driver?: WorkspaceDriver;
  execRunner?: (
    program: string,
    args: readonly string[],
    options?: { env?: Record<string, string>; timeoutMs?: number },
  ) => Promise<{ stdout: string; stderr: string }>;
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

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c ^= bytes[i] ?? 0;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

/** Generates a genuine minimal RGBA PNG image buffer for virtual/headless workspaces. */
export function buildSolidPngBase64(width: number, height: number): string {
  const w = Math.max(1, Math.min(256, Math.round(width)));
  const h = Math.max(1, Math.min(256, Math.round(height)));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + w * 4;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y += 1) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter None
    for (let x = 0; x < w; x += 1) {
      const px = rowOff + 1 + x * 4;
      raw[px] = 15;
      raw[px + 1] = 23;
      raw[px + 2] = 42;
      raw[px + 3] = 255;
    }
  }
  const idat = deflateSync(raw);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return png.toString("base64");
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

async function binaryExists(name: string): Promise<boolean> {
  const pathEntries = (process.env["PATH"] ?? "/usr/bin:/bin").split(":");
  for (const dir of pathEntries) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return true;
  }
  return false;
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

function pickFreeDisplayNumber(): number {
  const base = 70 + (process.pid % 40);
  for (let offset = 0; offset < 60; offset += 1) {
    const candidate = base + offset;
    if (!existsSync(`/tmp/.X${candidate}-lock`) && !existsSync(`/tmp/.X11-unix/X${candidate}`)) {
      return candidate;
    }
  }
  return 99 + Math.floor(Math.random() * 80);
}

async function terminateProcessGroup(child: ChildProcess | null, waitMs = 1500): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const pid = child.pid;
  const exitPromise = new Promise<void>((resolveExit) => {
    const timer = setTimeout(resolveExit, waitMs);
    timer.unref();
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
  const norm = posix.normalize(raw).replace(/\/+$/, "") || "/";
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
    "x11 = ctypes.cdll.LoadLibrary('libX11.so.6')",
    "xtst = ctypes.cdll.LoadLibrary('libXtst.so.6')",
    "x11.XOpenDisplay.restype = ctypes.c_void_p",
    "x11.XOpenDisplay.argtypes = [ctypes.c_char_p]",
    "x11.XStringToKeysym.restype = ctypes.c_ulong",
    "x11.XStringToKeysym.argtypes = [ctypes.c_char_p]",
    "x11.XKeysymToKeycode.restype = ctypes.c_ubyte",
    "x11.XKeysymToKeycode.argtypes = [ctypes.c_void_p, ctypes.c_ulong]",
    "xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]",
    "xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]",
    "xtst.XTestFakeKeyEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]",
    "dpy = x11.XOpenDisplay(None)",
    "if not dpy: sys.exit(2)",
    "def resolve_kc(ksym):",
    "  ks = x11.XStringToKeysym(ksym.encode('utf-8'))",
    "  return x11.XKeysymToKeycode(dpy, ks) if ks else 0",
    "def press_spec(spec):",
    "  kc = resolve_kc(spec['keysym'])",
    "  if not kc: return",
    "  shift_kc = resolve_kc('Shift_L') if spec.get('shift') else 0",
    "  if shift_kc: xtst.XTestFakeKeyEvent(dpy, shift_kc, 1, 0)",
    "  xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)",
    "  xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)",
    "  if shift_kc: xtst.XTestFakeKeyEvent(dpy, shift_kc, 0, 0)",
    "kind = ev['kind']",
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
    "      if kc:",
    "        xtst.XTestFakeKeyEvent(dpy, kc, 1, 0)",
    "        pressed.append(kc)",
    "    for kc in reversed(pressed):",
    "      xtst.XTestFakeKeyEvent(dpy, kc, 0, 0)",
    "  elif ev['keySpec']:",
    "    press_spec(ev['keySpec'])",
    "elif kind == 'type':",
    "  for spec in ev['typeSpecs']:",
    "    press_spec(spec)",
    "x11.XFlush(dpy)",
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

export class VirtualInProcessDriver implements WorkspaceDriver {
  readonly backend: WorkspaceBackend = "virtual";
  private readonly now: () => Date;

  constructor(now?: () => Date) {
    this.now = now ?? (() => new Date());
  }

  async start(config: {
    id: string;
    name: string;
    width: number;
    height: number;
    runtimeDir: string;
    mounts: readonly { hostPath: string; containerPath: string; readOnly: boolean }[];
  }): Promise<WorkspaceDriverHandle> {
    const profileDir = join(config.runtimeDir, config.id);
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    const displayNum = 800 + Math.floor(Math.random() * 150);
    const display = `:${displayNum}`;
    const waylandDisplay = `astra-virt-${config.id.slice(0, 8)}`;
    const env: Record<string, string> = {
      DISPLAY: display,
      WAYLAND_DISPLAY: waylandDisplay,
      XDG_CONFIG_HOME: join(profileDir, "config"),
      XDG_DATA_HOME: join(profileDir, "data"),
      AI_CHAN_NO_VIRTUAL_INPUT: "1",
      AI_CHAN_ISOLATED_WORKSPACE: config.id,
    };
    const inputLog: WorkspaceInputEvent[] = [];
    const base64 = buildSolidPngBase64(Math.min(64, config.width), Math.min(64, config.height));

    return {
      backend: "virtual",
      display,
      waylandDisplay,
      profileDir,
      env,
      captureFrame: async () => ({
        mimeType: "image/png",
        base64,
        width: config.width,
        height: config.height,
        capturedAt: this.now().toISOString(),
      }),
      sendInput: async (event) => {
        inputLog.push(event);
      },
      stop: async () => {
        await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }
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

    const profileDir = join(config.runtimeDir, config.id);
    const configHome = join(profileDir, "config");
    const dataHome = join(profileDir, "data");
    await mkdir(configHome, { recursive: true, mode: 0o700 });
    await mkdir(dataHome, { recursive: true, mode: 0o700 });

    if (this.backend === "bwrap-headless") {
      if (this.execRunner === defaultExecRunner && !(await binaryExists("bwrap"))) {
        throw new Error("bwrap binary is not installed; failing closed instead of leaking to host.");
      }
      if (config.appCommand !== undefined) {
        if (typeof config.appCommand !== "string" || !config.appCommand.trim() || config.appCommand.includes("\0")) {
          throw new Error("Invalid appCommand for bwrap-headless workspace.");
        }
      }
      if (config.appArgs !== undefined) {
        if (!Array.isArray(config.appArgs) || config.appArgs.some((a) => typeof a !== "string" || a.includes("\0"))) {
          throw new Error("Invalid appArgs for bwrap-headless workspace.");
        }
      }

      const bwrapWorkDir = join(profileDir, "work");
      await mkdir(bwrapWorkDir, { recursive: true, mode: 0o700 });
      const validatedMounts = config.mounts.map((m) => ({
        ...m,
        containerPath: validateContainerPath(m.containerPath),
      }));

      const bwrapArgs: string[] = [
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
      for (const sysRo of ["/usr", "/lib", "/lib64", "/bin", "/etc/alternatives"]) {
        if (existsSync(sysRo)) {
          bwrapArgs.push("--ro-bind", sysRo, sysRo);
        }
      }
      const mountsWork = validatedMounts.some((m) => m.containerPath === "/work");
      if (!mountsWork) {
        bwrapArgs.push("--bind", bwrapWorkDir, "/work");
      }
      for (const m of validatedMounts) {
        bwrapArgs.push(m.readOnly ? "--ro-bind" : "--bind", m.hostPath, m.containerPath);
      }
      bwrapArgs.push(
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

      let bwrapProc: ChildProcess | null = null;
      try {
        if (config.appCommand && this.execRunner === defaultExecRunner) {
          const fullArgs = [...bwrapArgs, "--", config.appCommand, ...(config.appArgs ?? [])];
          await new Promise<void>((resolveSpawn, rejectSpawn) => {
            const proc = spawn("bwrap", fullArgs, {
              stdio: ["ignore", "pipe", "pipe"],
              detached: true,
            });
            bwrapProc = proc;
            proc.unref();
            let stderrBuf = "";
            proc.stderr?.on("data", (chunk: Buffer) => {
              stderrBuf += chunk.toString("utf8");
            });
            let settled = false;
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              resolveSpawn();
            }, 150);
            timer.unref();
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
                    stderrBuf.trim() || `bwrap-headless process exited immediately with code ${String(code)}.`,
                  ),
                );
              }
            });
          });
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

    const socketDir = await allocateShortSocketDir(config.id);
    const waylandSocket = `wl-${randomBytes(4).toString("hex")}`;
    if (!WAYLAND_SOCKET_RE.test(waylandSocket)) {
      throw new Error(`Invalid Wayland socket name "${waylandSocket}".`);
    }

    const baseEnv: Record<string, string> = {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: profileDir,
      XDG_RUNTIME_DIR: socketDir,
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_HOME: dataHome,
      QT_QPA_PLATFORM: "wayland",
      AI_CHAN_NO_VIRTUAL_INPUT: "1",
    };

    let dbusProc: ChildProcess | null = null;
    let kwinProc: ChildProcess | null = null;
    let xwaylandProc: ChildProcess | null = null;
    let atSpiProc: ChildProcess | null = null;
    let xvfbProc: ChildProcess | null = null;
    let xDisplay: string | undefined;
    let atSpiBusAddress: string | undefined;

    const cleanup = async (): Promise<void> => {
      await terminateProcessGroup(xwaylandProc);
      await terminateProcessGroup(xvfbProc);
      await terminateProcessGroup(kwinProc);
      await terminateProcessGroup(atSpiProc);
      await terminateProcessGroup(dbusProc);
      await unmountPortalDocIfPresent(socketDir);
      await rm(socketDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(profileDir, { recursive: true, force: true }).catch(() => undefined);
    };

    try {
      if (this.backend === "xvfb") {
        if (!(await binaryExists("Xvfb"))) {
          throw new Error("Xvfb is not installed; failing closed instead of leaking to host.");
        }
        const dispNum = pickFreeDisplayNumber();
        xDisplay = `:${dispNum}`;
        if (!DISPLAY_RE.test(xDisplay)) throw new Error("Invalid X display.");
        xvfbProc = spawn(
          "Xvfb",
          [xDisplay, "-screen", "0", `${config.width}x${config.height}x24`, "-ac", "-noreset"],
          { env: baseEnv, stdio: "ignore", detached: true },
        );
        xvfbProc.unref();
        await waitForFile(`/tmp/.X11-unix/X${dispNum}`, 5000, xvfbProc);
        baseEnv["DISPLAY"] = xDisplay;
      } else {
        if (!(await binaryExists("kwin_wayland"))) {
          throw new Error("kwin_wayland is not installed; failing closed instead of leaking to host.");
        }
        if (this.backend === "kwin-xwayland" && !(await binaryExists("Xwayland"))) {
          throw new Error("Xwayland is not installed; failing closed instead of leaking to host.");
        }

        // Start isolated D-Bus session bus if dbus-daemon is available so we never touch host D-Bus.
        if (await binaryExists("dbus-daemon")) {
          const dbusReady = await new Promise<string>((resolveBus, rejectBus) => {
            const proc = spawn(
              "dbus-daemon",
              ["--session", "--nofork", "--nopidfile", "--print-address=1"],
              { env: baseEnv, stdio: ["ignore", "pipe", "ignore"], detached: true },
            );
            dbusProc = proc;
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
          baseEnv["DBUS_SESSION_BUS_ADDRESS"] = dbusReady;
        }

        kwinProc = spawn(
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
          { env: baseEnv, stdio: "ignore", detached: true },
        );
        kwinProc.unref();
        await waitForFile(join(socketDir, waylandSocket), 6000, kwinProc);
        baseEnv["WAYLAND_DISPLAY"] = waylandSocket;

        if (baseEnv["DBUS_SESSION_BUS_ADDRESS"] && (await binaryExists("dbus-update-activation-environment"))) {
          await this.execRunner(
            "dbus-update-activation-environment",
            ["WAYLAND_DISPLAY", "XDG_RUNTIME_DIR"],
            { env: baseEnv, timeoutMs: 3000 },
          ).catch(() => undefined);
        }

        if (existsSync("/usr/lib/at-spi2-registryd")) {
          atSpiProc = spawn("/usr/lib/at-spi2-registryd", [], {
            env: baseEnv,
            stdio: "ignore",
            detached: true,
          });
          atSpiProc.unref();
          atSpiBusAddress = baseEnv["DBUS_SESSION_BUS_ADDRESS"];
        }

        if (this.backend === "kwin-xwayland") {
          const dispNum = pickFreeDisplayNumber();
          xDisplay = `:${dispNum}`;
          if (!DISPLAY_RE.test(xDisplay)) throw new Error("Invalid Xwayland display.");
          xwaylandProc = spawn(
            "Xwayland",
            [xDisplay, "-geometry", `${config.width}x${config.height}`, "-ac", "-noreset"],
            { env: baseEnv, stdio: "ignore", detached: true },
          );
          xwaylandProc.unref();
          await waitForFile(`/tmp/.X11-unix/X${dispNum}`, 5000, xwaylandProc);
          baseEnv["DISPLAY"] = xDisplay;
        }
      }

      const captureFrame = async (): Promise<WorkspaceFrame> => {
        if (xDisplay && (await binaryExists("import"))) {
          const outFile = join(profileDir, `frame-${randomBytes(4).toString("hex")}.png`);
          try {
            await this.execRunner("import", ["-window", "root", outFile], {
              env: baseEnv,
              timeoutMs: 6000,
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
        if (baseEnv["WAYLAND_DISPLAY"] && (await binaryExists("spectacle"))) {
          const outFile = join(profileDir, `spectacle-${randomBytes(4).toString("hex")}.png`);
          try {
            await this.execRunner("spectacle", ["-b", "-n", "-f", "-o", outFile], {
              env: baseEnv,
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
        throw new Error(
          `No isolated frame capture tool (import/spectacle) available for backend "${this.backend}".`,
        );
      };

      const sendInput = async (event: WorkspaceInputEvent): Promise<void> => {
        if (!xDisplay) {
          throw new Error(
            `Isolated input injection requires Xwayland/Xvfb display; backend "${this.backend}" has no isolated X display.`,
          );
        }
        const script = buildIsolatedInputPythonScript(event, config.width, config.height);
        await this.execRunner("python3", ["-I", "-c", script], {
          env: baseEnv,
          timeoutMs: 4000,
        });
      };

      return {
        backend: this.backend,
        ...(xDisplay ? { display: xDisplay } : {}),
        ...(baseEnv["WAYLAND_DISPLAY"] ? { waylandDisplay: baseEnv["WAYLAND_DISPLAY"] } : {}),
        ...(atSpiBusAddress ? { atSpiBusAddress } : {}),
        socketDir,
        profileDir,
        env: baseEnv,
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
  private readonly now: () => Date;

  constructor(options: {
    backend: "win-desktop" | "win-sandbox";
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
      await this.execRunner("powershell.exe", ["-NoProfile", "-EncodedCommand", b64], {
        env,
        timeoutMs: 10_000,
      });
    }
    const base64 = buildSolidPngBase64(Math.min(64, config.width), Math.min(64, config.height));
    return {
      backend: this.backend,
      display: `WinSta0\\Astra_${config.id.slice(0, 8)}`,
      profileDir,
      env,
      captureFrame: async () => ({
        mimeType: "image/png",
        base64,
        width: config.width,
        height: config.height,
        capturedAt: this.now().toISOString(),
      }),
      sendInput: async () => undefined,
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
  private readonly now: () => Date;

  constructor(options: {
    execRunner?: (
      program: string,
      args: readonly string[],
      options?: { env?: Record<string, string>; timeoutMs?: number },
    ) => Promise<{ stdout: string; stderr: string }>;
    now?: () => Date;
  } = {}) {
    this.execRunner = options.execRunner ?? defaultExecRunner;
    this.now = options.now ?? (() => new Date());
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
    const base64 = buildSolidPngBase64(Math.min(64, config.width), Math.min(64, config.height));
    return {
      backend: "macos-sandbox",
      display: `macos-offscreen-${config.id.slice(0, 8)}`,
      profileDir,
      env: { AI_CHAN_NO_VIRTUAL_INPUT: "1", AI_CHAN_MACOS_SEATBELT: "1" },
      captureFrame: async () => ({
        mimeType: "image/png",
        base64,
        width: config.width,
        height: config.height,
        capturedAt: this.now().toISOString(),
      }),
      sendInput: async () => undefined,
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
  private readonly defaultBackend: WorkspaceBackend;
  private readonly explicitDriver?: WorkspaceDriver;
  private readonly execRunner?: IsolatedWorkspaceManagerOptions["execRunner"];
  private readonly now: () => Date;
  private readonly workspaces = new Map<string, InternalWorkspaceEntry>();
  private readonly pendingCreates = new Map<string, Promise<IsolatedWorkspaceInfo>>();
  private readonly controlListeners = new Set<WorkspaceControlListener>();
  private disposed = false;

  constructor(options: IsolatedWorkspaceManagerOptions = {}) {
    this.runtimeDir = options.runtimeDir ?? join(tmpdir(), "astra-isolated-workspaces");
    this.workspaceDir = options.workspaceDir ?? process.cwd();
    this.dataDir = options.dataDir;
    this.homeDir = options.homeDir ?? homedir();
    this.defaultBackend = options.defaultBackend ?? "virtual";
    this.explicitDriver = options.driver;
    this.execRunner = options.execRunner;
    this.now = options.now ?? (() => new Date());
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

  private resolveDriver(backendRaw: string | undefined): { backend: WorkspaceBackend; driver: WorkspaceDriver } {
    if (backendRaw !== undefined) {
      if (!(KNOWN_WORKSPACE_BACKENDS as readonly string[]).includes(backendRaw)) {
        throw new Error(
          `Unknown or unavailable isolated workspace backend "${backendRaw}". Refusing fallback to host display.`,
        );
      }
    }
    const backend = (backendRaw as WorkspaceBackend | undefined) ?? this.defaultBackend;
    if (this.explicitDriver && (backendRaw === undefined || this.explicitDriver.backend === backend)) {
      return { backend: this.explicitDriver.backend, driver: this.explicitDriver };
    }
    switch (backend) {
      case "kwin-xwayland":
      case "kwin-wayland":
      case "xvfb":
      case "bwrap-headless":
        return {
          backend,
          driver: new LinuxVirtualDisplayDriver({
            backend,
            ...(this.execRunner ? { execRunner: this.execRunner } : {}),
            now: this.now,
          }),
        };
      case "win-desktop":
      case "win-sandbox":
        return {
          backend,
          driver: new WindowsWorkspaceDriver({
            backend,
            ...(this.execRunner ? { execRunner: this.execRunner } : {}),
            now: this.now,
          }),
        };
      case "macos-sandbox":
        return {
          backend,
          driver: new MacOsWorkspaceDriver({
            ...(this.execRunner ? { execRunner: this.execRunner } : {}),
            now: this.now,
          }),
        };
      case "virtual":
        return {
          backend: "virtual",
          driver: new VirtualInProcessDriver(this.now),
        };
    }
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
      const { backend, driver } = this.resolveDriver(options.backend);

      await mkdir(this.runtimeDir, { recursive: true, mode: 0o700 });
      const handle = await driver.start({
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
      const info: IsolatedWorkspaceInfo = {
        id,
        name,
        backend,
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
  }
}

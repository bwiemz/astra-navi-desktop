import { createConnection, type Socket } from "node:net";
import { posix } from "node:path";
import { PRIVATE_WINDOW_TITLE } from "../core/desktop.ts";
import {
  CANONICAL_BANKING_WINDOW_TITLE_RE,
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "../core/privacyDefaults.ts";
import {
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  openSessionBus,
  type SessionBus,
} from "../core/sessionBus.ts";
import type { PerchDisplay, PerchPoint, PerchRect } from "../shared/windowPerching.ts";
import { KwinPerchBridge, type KwinPerchActiveWindow, type KwinPerchEvent } from "./kwin.ts";
import {
  createLinuxInputRegionBackend,
  LinuxInputRegionController,
  type InputRect,
  type LinuxInputRegionDiagnostics,
  type LinuxInputRegionSources,
  type WaylandInputRegionBridge,
  type X11ShapeInputBridge,
} from "./linuxInputRegion.ts";

/**
 * Multi-Compositor Wayland Perching Bridge Registry (`kwin-wayland`, `hyprland-ipc`,
 * `sway-wlroots`, `gnome-extension`, `x11-ewmh`) & Input-Only Click-Through Composition.
 *
 * Security & privacy invariants:
 * - Zero shell interpolation (`sh`, `hyprctl`, `swaymsg`, `dbus-send`, `gdbus` are NEVER spawned):
 *   Hyprland talks natively over Unix domain sockets (`.socket2.sock` + `.socket.sock`),
 *   Sway/wlroots speaks native binary `i3-ipc` framing over `$SWAYSOCK`, and GNOME talks over
 *   the persistent Unix-socket `SessionBus` (`openSessionBus()`).
 * - Strict address, container ID, and integer coordinate validation before transmitting any
 *   compositor move command.
 * - Applies the exact same canonical privacy filter as `KWIN_PRIVACY_FILTER` / `privacyDefaults.ts`
 *   (password managers, private/incognito browsers, sign-in/secret prompts, banking titles, and
 *   multi-pass percent decoding) so raw private titles never leave the bridge.
 * - Input-only click-through composes `LinuxInputRegionController` (`usesVisualSetShape: false`)
 *   and NEVER calls `BrowserWindow.setShape()`.
 * - Event-driven subscriptions (0% idle polling) on Hyprland & Sway with bounded reconnect backoff
 *   and clean resource teardown; graceful `"portal-only"` degradation on GNOME when the optional
 *   `app.astranavi.WindowBridge` Shell extension is absent.
 */

export type WaylandCompositorBackendKind =
  | "kwin-wayland"
  | "hyprland-ipc"
  | "sway-wlroots"
  | "gnome-extension"
  | "x11-ewmh";

export type WaylandDegradationMode =
  | "native-compositor"
  | "portal-only"
  | "x11-bounds"
  | "unsupported";

export type WaylandCompositorEvent = KwinPerchEvent;
export type WaylandActiveWindow = KwinPerchActiveWindow;

export interface WaylandCompositorPerchBridge {
  readonly running: boolean;
  readonly compositorKind: WaylandCompositorBackendKind;
  readonly degradationMode: WaylandDegradationMode;
  readonly usesVisualSetShape: false;
  start(): Promise<boolean>;
  sendMove(x: number, y: number): void;
  sendRestore(x: number, y: number): void;
  sendPoll?(): void;
  setCompanionLayer?(keepAbove: boolean, skipTaskbar: boolean): Promise<boolean>;
  stop(restoreTo?: { x: number; y: number } | null): Promise<void>;
}

export interface WaylandCompositorDetection {
  readonly kind: WaylandCompositorBackendKind | null;
  readonly isWayland: boolean;
  readonly desktop: string;
  readonly sessionType: string;
  readonly degradationMode: WaylandDegradationMode;
  readonly socketPath: string | null;
  readonly eventSocketPath: string | null;
}

export interface WaylandPerchBridgeCreateOptions {
  appId: string;
  title: string;
  ownPid?: number;
  ownApps?: readonly string[];
  scriptDir?: string;
  env?: NodeJS.ProcessEnv;
  hyprlandSocketPath?: string;
  hyprlandEventSocketPath?: string;
  swaySocketPath?: string;
  gnomePollIntervalMs?: number;
  onEvent(event: WaylandCompositorEvent): void;
}

export interface WaylandCompositorBridgeDescriptor {
  readonly kind: WaylandCompositorBackendKind;
  readonly displayName: string;
  readonly eventDriven: boolean;
  readonly supportsLayerShell: boolean;
  readonly usesVisualSetShape: false;
  createBridge(options: WaylandPerchBridgeCreateOptions): WaylandCompositorPerchBridge;
}

const DEFAULT_OWN_APPS = [
  "astra-navi",
  "astra-navi-desktop",
  "ai-chan",
  "ai-chan-desktop",
  "electron",
];

const COORD_MIN = -32_768;
const COORD_MAX = 32_768;

const HYPR_SIGNATURE_RE = /^[A-Za-z0-9._-]+$/;
const HYPR_ADDRESS_RE = /^(?:0x)?[0-9a-fA-F]{1,20}$/;
const SWAY_CON_ID_RE = /^[1-9]\d{0,15}$/;

const MAX_EVENT_LINE_BYTES = 256 * 1024;
const MAX_SOCKET_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_IPC_TIMEOUT_MS = 2_000;
const DEFAULT_RECONNECT_INITIAL_MS = 200;
const DEFAULT_RECONNECT_MAX_MS = 5_000;
const DEFAULT_RECONNECT_MAX_ATTEMPTS = 8;

// ---------- Canonical Privacy Redaction (exact KWIN_PRIVACY_FILTER parity) ----------

function safePercentDecode(text: string, maxPasses = 64): string {
  let current = text;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = current.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run);
      } catch {
        return run.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
          try {
            return decodeURIComponent(one);
          } catch {
            return one;
          }
        });
      }
    });
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Evaluates whether a compositor-reported window is private (password managers, secret prompts,
 * private/incognito browsers, sign-in dialogs, banking sessions, or percent-encoded equivalents),
 * maintaining 1:1 parity with `KWIN_PRIVACY_FILTER` and `src/core/privacyDefaults.ts`.
 */
export function isCompositorWindowPrivate(app: string, title: string): boolean {
  if (isPrivateAppName(app)) return true;
  if (
    CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(title) ||
    isPrivateWindowTitle(title) ||
    isBankingWindowTitle(title)
  ) {
    return true;
  }
  const decoded = safePercentDecode(title);
  if (decoded === title) return false;
  return (
    CANONICAL_SENSITIVE_WINDOW_TITLE_RE.test(decoded) ||
    CANONICAL_BANKING_WINDOW_TITLE_RE.test(decoded)
  );
}

/**
 * Redacts private window titles to `PRIVATE_WINDOW_TITLE` (`"Private window"`) immediately at the
 * compositor bridge boundary before any event leaves the bridge.
 */
export function redactCompositorWindowTitle(
  app: string,
  title: string,
  maxLen = 160,
): { title: string; isPrivate: boolean } {
  if (isCompositorWindowPrivate(app, title)) {
    return { title: PRIVATE_WINDOW_TITLE, isPrivate: true };
  }
  return { title: title.slice(0, maxLen), isPrivate: false };
}

// ---------- Strict Coordinate / Address / Container-ID Validation ----------

export function validateBoundedCoordinate(value: number): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < COORD_MIN || rounded > COORD_MAX) return null;
  return rounded;
}

export function normalizeHyprlandAddress(raw: string): string | null {
  const trimmed = raw.trim();
  if (!HYPR_ADDRESS_RE.test(trimmed)) return null;
  const hex = trimmed.startsWith("0x") || trimmed.startsWith("0X") ? trimmed.slice(2) : trimmed;
  return `0x${hex.toLowerCase()}`;
}

/**
 * Builds a strictly validated Hyprland IPC `movewindowpixel` command with zero shell interpolation.
 * Returns `null` if the window address or coordinates fail validation.
 */
export function buildHyprlandMoveCommand(address: string, x: number, y: number): string | null {
  const safeAddr = normalizeHyprlandAddress(address);
  const nx = validateBoundedCoordinate(x);
  const ny = validateBoundedCoordinate(y);
  if (safeAddr === null || nx === null || ny === null) return null;
  return `dispatch movewindowpixel exact ${nx} ${ny},address:${safeAddr}`;
}

export function normalizeSwayConId(raw: number | string): number | null {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  const trimmed = raw.trim();
  if (!SWAY_CON_ID_RE.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Builds a strictly validated Sway `i3-ipc` `RUN_COMMAND` payload moving a single container by
 * numeric `con_id`. Returns `null` if `conId` or coordinates fail validation.
 */
export function buildSwayMoveCommand(
  conId: number | string,
  x: number,
  y: number,
): string | null {
  const safeId = normalizeSwayConId(conId);
  const nx = validateBoundedCoordinate(x);
  const ny = validateBoundedCoordinate(y);
  if (safeId === null || nx === null || ny === null) return null;
  return `[con_id=${safeId}] move position ${nx} ${ny}`;
}

export function buildSwayLayerCommand(
  conId: number | string,
  keepAbove: boolean,
): string | null {
  const safeId = normalizeSwayConId(conId);
  if (safeId === null) return null;
  const sticky = keepAbove ? "enable" : "disable";
  return `[con_id=${safeId}] floating enable, sticky ${sticky}`;
}

// ---------- Compositor Detection ----------

export function resolveHyprlandSocketPaths(
  env: NodeJS.ProcessEnv = process.env,
): { commandSocket: string; eventSocket: string } | null {
  const sig = (env["HYPRLAND_INSTANCE_SIGNATURE"] ?? "").trim();
  if (!sig || !HYPR_SIGNATURE_RE.test(sig) || sig.includes("..")) return null;
  const runtimeDir = (env["XDG_RUNTIME_DIR"] ?? "").trim();
  const baseDir =
    runtimeDir && posix.isAbsolute(runtimeDir) && !runtimeDir.includes("\0")
      ? posix.join(runtimeDir, "hypr", sig)
      : posix.join("/tmp", "hypr", sig);
  return {
    commandSocket: posix.join(baseDir, ".socket.sock"),
    eventSocket: posix.join(baseDir, ".socket2.sock"),
  };
}

/**
 * Detects the active Linux display compositor from standard environment variables
 * (`HYPRLAND_INSTANCE_SIGNATURE`, `SWAYSOCK`, `XDG_CURRENT_DESKTOP`, `WAYLAND_DISPLAY`, `DISPLAY`).
 */
export function detectWaylandCompositor(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): WaylandCompositorDetection {
  const desktop =
    (env["XDG_CURRENT_DESKTOP"] ?? env["DESKTOP_SESSION"] ?? "unknown").trim() || "unknown";
  const sessionType = (env["XDG_SESSION_TYPE"] ?? "unknown").trim().toLowerCase() || "unknown";

  if (platform !== "linux") {
    return {
      kind: null,
      isWayland: false,
      desktop: platform,
      sessionType: platform,
      degradationMode: "unsupported",
      socketPath: null,
      eventSocketPath: null,
    };
  }

  const hyprPaths = resolveHyprlandSocketPaths(env);
  if (hyprPaths) {
    return {
      kind: "hyprland-ipc",
      isWayland: true,
      desktop,
      sessionType: "wayland",
      degradationMode: "native-compositor",
      socketPath: hyprPaths.commandSocket,
      eventSocketPath: hyprPaths.eventSocket,
    };
  }

  const swaySock = (env["SWAYSOCK"] ?? "").trim();
  if (swaySock && posix.isAbsolute(swaySock) && !swaySock.includes("\0")) {
    return {
      kind: "sway-wlroots",
      isWayland: true,
      desktop,
      sessionType: "wayland",
      degradationMode: "native-compositor",
      socketPath: swaySock,
      eventSocketPath: swaySock,
    };
  }

  const waylandDisplay = (env["WAYLAND_DISPLAY"] ?? "").trim();
  const x11Display = (env["DISPLAY"] ?? "").trim();
  const isWayland = sessionType === "wayland" || Boolean(waylandDisplay);
  const desktopUpper = desktop.toUpperCase();

  if (isWayland && (desktopUpper.includes("KDE") || desktopUpper.includes("PLASMA"))) {
    return {
      kind: "kwin-wayland",
      isWayland: true,
      desktop,
      sessionType: "wayland",
      degradationMode: "native-compositor",
      socketPath: null,
      eventSocketPath: null,
    };
  }

  if (isWayland && desktopUpper.includes("GNOME")) {
    return {
      kind: "gnome-extension",
      isWayland: true,
      desktop,
      sessionType: "wayland",
      degradationMode: "native-compositor",
      socketPath: null,
      eventSocketPath: null,
    };
  }

  if (!isWayland && (sessionType === "x11" || Boolean(x11Display))) {
    return {
      kind: "x11-ewmh",
      isWayland: false,
      desktop,
      sessionType: "x11",
      degradationMode: "x11-bounds",
      socketPath: null,
      eventSocketPath: null,
    };
  }

  if (isWayland) {
    return {
      kind: null,
      isWayland: true,
      desktop,
      sessionType: "wayland",
      degradationMode: "portal-only",
      socketPath: null,
      eventSocketPath: null,
    };
  }

  return {
    kind: null,
    isWayland: false,
    desktop,
    sessionType,
    degradationMode: "unsupported",
    socketPath: null,
    eventSocketPath: null,
  };
}

// ---------- Helpers Shared Across Backends ----------

function isCompanionMatch(
  win: { pid: number; app: string; title: string },
  ownPid: number,
  appId: string,
  companionTitle: string,
): boolean {
  const titleMatch = win.title === companionTitle;
  if (ownPid > 0 && win.pid === ownPid && titleMatch) return true;
  const appLower = win.app.trim().toLowerCase();
  const idLower = appId.trim().toLowerCase();
  if (idLower && (appLower === idLower || appLower.endsWith(`.${idLower}`)) && titleMatch) {
    return true;
  }
  return false;
}

function isOwnAppWindow(
  win: { pid: number; app: string },
  ownPid: number,
  ownApps: readonly string[],
): boolean {
  if (ownPid > 0 && win.pid === ownPid) return true;
  const appLower = win.app.trim().toLowerCase();
  if (!appLower) return false;
  return ownApps.some((own) => appLower === own || appLower.endsWith(`.${own}`));
}

function computeDesktopSizeFromDisplays(
  displays: readonly PerchDisplay[],
): { width: number; height: number } {
  let maxX = 0;
  let maxY = 0;
  for (const d of displays) {
    const r = d.bounds ?? d.workArea;
    maxX = Math.max(maxX, r.x + r.width);
    maxY = Math.max(maxY, r.y + r.height);
  }
  return maxX > 0 && maxY > 0 ? { width: Math.round(maxX), height: Math.round(maxY) } : { width: 1920, height: 1080 };
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// ---------- Backend 1: Hyprland IPC (.socket2.sock + .socket.sock) ----------

export interface HyprlandSocket2Event {
  readonly event: string;
  readonly data: string;
}

/** Parses one newline-delimited Hyprland `.socket2.sock` frame (`EVENT>>DATA`). */
export function parseHyprlandSocket2Line(line: string): HyprlandSocket2Event | null {
  const trimmed = line.replace(/\r$/, "");
  const sep = trimmed.indexOf(">>");
  if (sep <= 0) return null;
  return {
    event: trimmed.slice(0, sep),
    data: trimmed.slice(sep + 2),
  };
}

export function parseHyprlandMonitors(rawJson: string): PerchDisplay[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const displays: PerchDisplay[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const entry = parsed[i];
    if (!entry || typeof entry !== "object") continue;
    const m = entry as Record<string, unknown>;
    const rawW = finiteNumber(m["width"], 0);
    const rawH = finiteNumber(m["height"], 0);
    if (rawW <= 0 || rawH <= 0) continue;

    const scale = finiteNumber(m["scale"], 1);
    const safeScale = scale > 0 ? scale : 1;
    const transform = finiteNumber(m["transform"], 0);
    const rotated = Math.abs(Math.trunc(transform)) % 2 === 1;
    const logicalW = Math.max(1, Math.round((rotated ? rawH : rawW) / safeScale));
    const logicalH = Math.max(1, Math.round((rotated ? rawW : rawH) / safeScale));
    const x = Math.round(finiteNumber(m["x"], 0));
    const y = Math.round(finiteNumber(m["y"], 0));

    const reserved = Array.isArray(m["reserved"]) ? (m["reserved"] as unknown[]) : [];
    const resLeft = Math.max(0, Math.round(finiteNumber(reserved[0], 0)));
    const resTop = Math.max(0, Math.round(finiteNumber(reserved[1], 0)));
    const resRight = Math.max(0, Math.round(finiteNumber(reserved[2], 0)));
    const resBottom = Math.max(0, Math.round(finiteNumber(reserved[3], 0)));

    const bounds: PerchRect = { x, y, width: logicalW, height: logicalH };
    const workArea: PerchRect = {
      x: x + resLeft,
      y: y + resTop,
      width: Math.max(1, logicalW - resLeft - resRight),
      height: Math.max(1, logicalH - resTop - resBottom),
    };
    const name = typeof m["name"] === "string" && m["name"].trim() ? m["name"].trim() : `monitor-${i}`;
    displays.push({
      id: name,
      workArea,
      bounds,
      scaleFactor: safeScale,
      primary: i === 0,
    });
  }
  return displays;
}

interface ParsedHyprlandClient {
  readonly address: string;
  readonly rawApp: string;
  readonly rawTitle: string;
  readonly activeWindow: WaylandActiveWindow;
  readonly focusHistoryId: number;
}

function parseHyprlandClientRecord(
  rec: Record<string, unknown>,
  monitorNamesById: ReadonlyMap<number, string>,
): ParsedHyprlandClient | null {
  const rawAddr = typeof rec["address"] === "string" ? rec["address"] : "";
  const address = normalizeHyprlandAddress(rawAddr);
  if (!address) return null;

  const at = Array.isArray(rec["at"]) ? (rec["at"] as unknown[]) : null;
  const size = Array.isArray(rec["size"]) ? (rec["size"] as unknown[]) : null;
  if (!at || !size) return null;

  const width = Math.round(finiteNumber(size[0], 0));
  const height = Math.round(finiteNumber(size[1], 0));
  if (width <= 0 || height <= 0) return null;

  const x = Math.round(finiteNumber(at[0], 0));
  const y = Math.round(finiteNumber(at[1], 0));

  const app =
    (typeof rec["class"] === "string" && rec["class"].trim()) ||
    (typeof rec["initialClass"] === "string" && rec["initialClass"].trim()) ||
    "";
  const rawTitle =
    (typeof rec["title"] === "string" ? rec["title"] : "") ||
    (typeof rec["initialTitle"] === "string" ? rec["initialTitle"] : "");
  const redacted = redactCompositorWindowTitle(app, rawTitle);

  const rawFs = rec["fullscreen"];
  const fsMode = typeof rec["fullscreenMode"] === "number" ? rec["fullscreenMode"] : undefined;
  let fullScreen = false;
  let maximized = false;
  if (typeof rawFs === "boolean") {
    if (rawFs && fsMode === 1) maximized = true;
    else fullScreen = rawFs;
  } else if (typeof rawFs === "number") {
    if (rawFs === 1 && fsMode === 1) maximized = true;
    else if (rawFs >= 1) fullScreen = true;
  }
  if (rec["fullscreenClient"] === 2) fullScreen = true;

  const monitorRaw = rec["monitor"];
  let displayId: string | null = null;
  if (typeof monitorRaw === "string" && monitorRaw.trim()) {
    displayId = monitorRaw.trim();
  } else if (typeof monitorRaw === "number") {
    displayId = monitorNamesById.get(monitorRaw) ?? `monitor-${monitorRaw}`;
  }

  const activeWindow: WaylandActiveWindow = {
    id: address,
    app,
    title: redacted.title,
    privateInKwin: redacted.isPrivate,
    pid: Math.trunc(finiteNumber(rec["pid"], -1)),
    fullScreen,
    minimized: rec["mapped"] === false || rec["hidden"] === true,
    maximized,
    dialog: rec["floating"] === true && Boolean(rec["transient"]),
    normalWindow: true,
    displayId,
    rect: { x, y, width, height },
  };

  return {
    address,
    rawApp: app,
    rawTitle,
    activeWindow,
    focusHistoryId: finiteNumber(rec["focusHistoryID"], Number.MAX_SAFE_INTEGER),
  };
}

export interface HyprlandIpcPerchBridgeOptions {
  appId: string;
  title: string;
  ownPid?: number;
  ownApps?: readonly string[];
  env?: NodeJS.ProcessEnv;
  commandSocketPath?: string;
  eventSocketPath?: string;
  ipcTimeoutMs?: number;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  maxReconnectAttempts?: number;
  onEvent(event: WaylandCompositorEvent): void;
}

/**
 * Event-driven Hyprland IPC bridge (`.socket2.sock` events + `.socket.sock` JSON queries &
 * validated `movewindowpixel` dispatch). Zero idle polling and zero shell interpolation.
 */
export class HyprlandIpcPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "hyprland-ipc" as const;
  readonly usesVisualSetShape = false as const;

  private readonly options: HyprlandIpcPerchBridgeOptions;
  private readonly ownPid: number;
  private readonly ownApps: readonly string[];
  private readonly commandSocketPath: string | null;
  private readonly eventSocketPath: string | null;
  private readonly ipcTimeoutMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxReconnectAttempts: number;

  private started = false;
  private stopping = false;
  private eventSocket: Socket | null = null;
  private eventBuffer = "";
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private readonly activeCommandSockets = new Set<Socket>();

  private companionAddress: string | null = null;
  private companionRect: PerchRect | null = null;
  private displays: PerchDisplay[] = [];
  private monitorNamesById = new Map<number, string>();
  private lastCursor: PerchPoint | null = null;
  private lastActive: WaylandActiveWindow | null = null;
  private activeFullscreenOverride: boolean | null = null;

  private moveInFlight = false;
  private queuedMove: { x: number; y: number } | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshPendingType: WaylandCompositorEvent["type"] | null = null;

  constructor(options: HyprlandIpcPerchBridgeOptions) {
    this.options = options;
    this.ownPid = options.ownPid ?? process.pid;
    this.ownApps = (options.ownApps ?? DEFAULT_OWN_APPS).map((a) => a.toLowerCase());
    const resolved = resolveHyprlandSocketPaths(options.env ?? process.env);
    this.commandSocketPath = options.commandSocketPath ?? resolved?.commandSocket ?? null;
    this.eventSocketPath = options.eventSocketPath ?? resolved?.eventSocket ?? null;
    this.ipcTimeoutMs = Math.max(100, options.ipcTimeoutMs ?? DEFAULT_IPC_TIMEOUT_MS);
    this.reconnectInitialMs = Math.max(10, options.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS);
    this.reconnectMaxMs = Math.max(this.reconnectInitialMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.maxReconnectAttempts = Math.max(0, options.maxReconnectAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS);
  }

  get running(): boolean {
    return this.started && !this.stopping;
  }

  get degradationMode(): WaylandDegradationMode {
    return this.commandSocketPath && this.eventSocketPath ? "native-compositor" : "portal-only";
  }

  /** Exposed for diagnostics and tests. */
  get reconnectCount(): number {
    return this.reconnectAttempts;
  }

  async start(): Promise<boolean> {
    if (this.started) return true;
    if (!this.commandSocketPath || !this.eventSocketPath) return false;
    this.stopping = false;
    this.reconnectAttempts = 0;

    try {
      await this.connectEventSocket();
      this.started = true;
      await this.refreshSnapshot("init", true);
      return true;
    } catch {
      this.cleanupEventSocket();
      this.started = false;
      return false;
    }
  }

  sendMove(x: number, y: number): void {
    if (!this.running) return;
    const nx = validateBoundedCoordinate(x);
    const ny = validateBoundedCoordinate(y);
    if (nx === null || ny === null) return;
    this.queuedMove = { x: nx, y: ny };
    void this.drainMoveQueue();
  }

  sendRestore(x: number, y: number): void {
    this.sendMove(x, y);
  }

  sendPoll(): void {
    if (!this.running) return;
    void this.pollCursorOnly();
  }

  async stop(restoreTo?: { x: number; y: number } | null): Promise<void> {
    if (!this.started && !this.eventSocket && !this.reconnectTimer) return;
    this.stopping = true;
    this.started = false;
    this.queuedMove = null;
    this.clearReconnectTimer();
    this.cleanupEventSocket();

    if (restoreTo && this.companionAddress) {
      const cmd = buildHyprlandMoveCommand(this.companionAddress, restoreTo.x, restoreTo.y);
      if (cmd) {
        await this.sendCommand(cmd, Math.min(this.ipcTimeoutMs, 600)).catch(() => undefined);
      }
    }

    for (const sock of this.activeCommandSockets) {
      sock.destroy();
    }
    this.activeCommandSockets.clear();
  }

  /** Sends one Hyprland command directly over `.socket.sock` (zero shell). */
  sendCommand(command: string, timeoutMs = this.ipcTimeoutMs): Promise<string> {
    const path = this.commandSocketPath;
    if (!path) return Promise.reject(new Error("Hyprland command socket path is unavailable."));
    if (command.includes("\0") || command.includes("\n") || command.includes("\r")) {
      return Promise.reject(new Error("Invalid control characters in Hyprland IPC command."));
    }
    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      this.activeCommandSockets.add(socket);
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const finish = (err: Error | null, payload?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeCommandSockets.delete(socket);
        socket.destroy();
        if (err) reject(err);
        else resolve(payload ?? "");
      };

      const timer = setTimeout(() => {
        finish(new Error("Hyprland IPC command timed out."));
      }, timeoutMs);
      timer.unref();

      socket.once("connect", () => {
        socket.write(command, "utf8");
      });
      socket.on("data", (chunk: Buffer) => {
        totalBytes += chunk.length;
        if (totalBytes > MAX_SOCKET_RESPONSE_BYTES) {
          finish(new Error("Hyprland IPC response exceeded safety ceiling."));
          return;
        }
        chunks.push(chunk);
      });
      socket.once("end", () => {
        finish(null, Buffer.concat(chunks).toString("utf8"));
      });
      socket.once("error", (err) => {
        finish(err);
      });
      socket.once("close", () => {
        if (!settled) {
          finish(null, Buffer.concat(chunks).toString("utf8"));
        }
      });
    });
  }

  private connectEventSocket(): Promise<void> {
    const path = this.eventSocketPath;
    if (!path) return Promise.reject(new Error("Hyprland event socket path is unavailable."));

    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      let connected = false;

      const timer = setTimeout(() => {
        if (!connected) {
          socket.destroy();
          reject(new Error("Timed out connecting to Hyprland .socket2.sock."));
        }
      }, this.ipcTimeoutMs);
      timer.unref();

      socket.once("connect", () => {
        connected = true;
        clearTimeout(timer);
        this.eventSocket = socket;
        this.eventBuffer = "";
        this.reconnectAttempts = 0;
        resolve();
      });

      socket.on("data", (chunk: Buffer) => {
        this.handleEventData(chunk.toString("utf8"));
      });

      socket.on("error", (err) => {
        clearTimeout(timer);
        if (!connected) {
          socket.destroy();
          reject(err);
          return;
        }
        this.handleEventDisconnect();
      });

      socket.on("close", () => {
        clearTimeout(timer);
        if (this.eventSocket === socket) {
          this.eventSocket = null;
        }
        if (connected) {
          this.handleEventDisconnect();
        }
      });
    });
  }

  private handleEventData(text: string): void {
    if (this.stopping) return;
    this.eventBuffer += text;
    if (this.eventBuffer.length > MAX_EVENT_LINE_BYTES) {
      this.eventBuffer = "";
      return;
    }

    for (;;) {
      const nl = this.eventBuffer.indexOf("\n");
      if (nl === -1) break;
      const line = this.eventBuffer.slice(0, nl);
      this.eventBuffer = this.eventBuffer.slice(nl + 1);
      const parsed = parseHyprlandSocket2Line(line);
      if (parsed) {
        this.handleSocket2Event(parsed);
      }
    }
  }

  private handleSocket2Event(ev: HyprlandSocket2Event): void {
    if (!this.running) return;
    switch (ev.event) {
      case "activewindowv2": {
        this.activeFullscreenOverride = null;
        this.scheduleRefresh("active");
        break;
      }
      case "movewindowv2": {
        this.scheduleRefresh("geom");
        break;
      }
      case "fullscreen": {
        const flag = ev.data.trim();
        this.activeFullscreenOverride = flag === "1" || flag === "true";
        if (this.lastActive) {
          this.lastActive = {
            ...this.lastActive,
            fullScreen: this.activeFullscreenOverride,
          };
        }
        this.scheduleRefresh("active");
        break;
      }
      case "monitoradded":
      case "monitoraddedv2":
      case "monitorremoved":
      case "monitorremovedv2": {
        this.scheduleRefresh("screens");
        break;
      }
      case "windowtitlev2": {
        // Re-check active window in case a browser switched to Private Browsing or banking tab.
        const comma = ev.data.indexOf(",");
        const addr = comma > 0 ? normalizeHyprlandAddress(ev.data.slice(0, comma)) : null;
        if (!addr || addr === this.lastActive?.id) {
          this.scheduleRefresh("active");
        }
        break;
      }
      case "closewindow": {
        const closedAddr = normalizeHyprlandAddress(ev.data);
        if (closedAddr && closedAddr === this.companionAddress) {
          this.companionAddress = null;
          this.companionRect = null;
        }
        this.scheduleRefresh("active");
        break;
      }
      default:
        break;
    }
  }

  private scheduleRefresh(eventType: WaylandCompositorEvent["type"]): void {
    if (!this.running) return;
    if (this.refreshInFlight) {
      // Upgrade pending type if screens or init was requested.
      if (this.refreshPendingType !== "screens") {
        this.refreshPendingType = eventType;
      }
      return;
    }
    const includeMonitors = eventType === "screens" || eventType === "init" || this.displays.length === 0;
    const run = this.refreshSnapshot(eventType, includeMonitors)
      .catch(() => undefined)
      .finally(() => {
        if (this.refreshInFlight === run) {
          this.refreshInFlight = null;
        }
        const pending = this.refreshPendingType;
        this.refreshPendingType = null;
        if (pending && this.running) {
          this.scheduleRefresh(pending);
        }
      });
    this.refreshInFlight = run;
  }

  private async refreshSnapshot(
    eventType: WaylandCompositorEvent["type"],
    includeMonitors: boolean,
  ): Promise<void> {
    if (this.stopping) return;

    if (includeMonitors) {
      const monitorsRaw = await this.sendCommand("j/monitors").catch(() => "");
      if (monitorsRaw) {
        this.updateMonitorsFromJson(monitorsRaw);
      }
    }

    const [activeRaw, cursorRaw, clientsRaw] = await Promise.all([
      this.sendCommand("j/activewindow").catch(() => ""),
      this.sendCommand("j/cursorpos").catch(() => ""),
      !this.companionAddress || eventType === "init" || eventType === "geom"
        ? this.sendCommand("j/clients").catch(() => "")
        : Promise.resolve(""),
    ]);
    if (this.stopping) return;

    if (cursorRaw) {
      const parsedCursor = this.parseCursorJson(cursorRaw);
      if (parsedCursor) this.lastCursor = parsedCursor;
    }

    let clients: ParsedHyprlandClient[] = [];
    if (clientsRaw) {
      clients = this.parseClientsJson(clientsRaw);
      this.locateCompanionFromClients(clients);
    }

    let active = this.parseActiveWindowJson(activeRaw);
    if (active && this.activeFullscreenOverride !== null) {
      active = { ...active, fullScreen: this.activeFullscreenOverride };
    }

    if (active && isOwnAppWindow(active, this.ownPid, this.ownApps)) {
      if (isCompanionMatch(active, this.ownPid, this.options.appId, this.options.title)) {
        this.companionAddress = active.id;
        this.companionRect = { ...active.rect };
      }
      // If Astra herself is focused, preserve topmost real non-own window (KWin parity).
      const fallback = this.selectTopNonOwnClient(clients);
      if (fallback) {
        active = fallback;
      }
    }

    this.lastActive = active;

    this.options.onEvent({
      type: eventType,
      companionRect: this.companionRect ? { ...this.companionRect } : null,
      userDragging: false,
      cursor: this.lastCursor ? { ...this.lastCursor } : null,
      displays: this.displays.map((d) => ({
        ...d,
        workArea: { ...d.workArea },
        ...(d.bounds ? { bounds: { ...d.bounds } } : {}),
      })),
      desktopSize: computeDesktopSizeFromDisplays(this.displays),
      active,
    });
  }

  private async pollCursorOnly(): Promise<void> {
    if (!this.running) return;
    const cursorRaw = await this.sendCommand("j/cursorpos").catch(() => "");
    if (!this.running || !cursorRaw) return;
    const cursor = this.parseCursorJson(cursorRaw);
    if (!cursor) return;
    this.lastCursor = cursor;
    this.options.onEvent({
      type: "cursor",
      companionRect: this.companionRect ? { ...this.companionRect } : null,
      userDragging: false,
      cursor: { ...cursor },
    });
  }

  private async drainMoveQueue(): Promise<void> {
    if (this.moveInFlight || !this.running) return;
    this.moveInFlight = true;
    try {
      while (this.queuedMove && this.running) {
        const next = this.queuedMove;
        this.queuedMove = null;
        if (!this.companionAddress) {
          const clientsRaw = await this.sendCommand("j/clients").catch(() => "");
          if (clientsRaw) {
            this.locateCompanionFromClients(this.parseClientsJson(clientsRaw));
          }
        }
        if (!this.companionAddress) break;
        const cmd = buildHyprlandMoveCommand(this.companionAddress, next.x, next.y);
        if (!cmd) continue;
        await this.sendCommand(cmd).catch(() => undefined);
        if (this.companionRect) {
          this.companionRect = { ...this.companionRect, x: next.x, y: next.y };
        }
      }
    } finally {
      this.moveInFlight = false;
    }
  }

  private updateMonitorsFromJson(rawJson: string): void {
    const displays = parseHyprlandMonitors(rawJson);
    if (displays.length > 0) {
      this.displays = displays;
    }
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (Array.isArray(parsed)) {
        this.monitorNamesById.clear();
        for (const item of parsed) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          if (typeof rec["id"] === "number" && typeof rec["name"] === "string") {
            this.monitorNamesById.set(rec["id"], rec["name"]);
          }
        }
      }
    } catch {
      // Ignore malformed monitor ID map.
    }
  }

  private parseCursorJson(rawJson: string): PerchPoint | null {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (!parsed || typeof parsed !== "object") return null;
      const rec = parsed as Record<string, unknown>;
      const x = validateBoundedCoordinate(Number(rec["x"]));
      const y = validateBoundedCoordinate(Number(rec["y"]));
      if (x === null || y === null) return null;
      return { x, y };
    } catch {
      return null;
    }
  }

  private parseActiveWindowJson(rawJson: string): WaylandActiveWindow | null {
    if (!rawJson.trim()) return null;
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const client = parseHyprlandClientRecord(
        parsed as Record<string, unknown>,
        this.monitorNamesById,
      );
      return client ? client.activeWindow : null;
    } catch {
      return null;
    }
  }

  private parseClientsJson(rawJson: string): ParsedHyprlandClient[] {
    try {
      const parsed = JSON.parse(rawJson) as unknown;
      if (!Array.isArray(parsed)) return [];
      const out: ParsedHyprlandClient[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const client = parseHyprlandClientRecord(
          item as Record<string, unknown>,
          this.monitorNamesById,
        );
        if (client) out.push(client);
      }
      return out;
    } catch {
      return [];
    }
  }

  private locateCompanionFromClients(clients: readonly ParsedHyprlandClient[]): void {
    for (const c of clients) {
      if (
        isCompanionMatch(
          { pid: c.activeWindow.pid, app: c.rawApp, title: c.rawTitle },
          this.ownPid,
          this.options.appId,
          this.options.title,
        )
      ) {
        this.companionAddress = c.address;
        this.companionRect = { ...c.activeWindow.rect };
        return;
      }
    }
  }

  private selectTopNonOwnClient(clients: readonly ParsedHyprlandClient[]): WaylandActiveWindow | null {
    let best: ParsedHyprlandClient | null = null;
    for (const c of clients) {
      if (c.activeWindow.minimized) continue;
      if (isOwnAppWindow(c.activeWindow, this.ownPid, this.ownApps)) continue;
      if (!best || c.focusHistoryId < best.focusHistoryId) {
        best = c;
      }
    }
    return best ? best.activeWindow : null;
  }

  private handleEventDisconnect(): void {
    if (this.stopping || !this.started) return;
    if (this.reconnectTimer !== null) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.started = false;
      return;
    }
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectInitialMs * 2 ** this.reconnectAttempts,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopping || !this.started) return;
      void this.connectEventSocket()
        .then(() => {
          if (this.running) {
            this.scheduleRefresh("init");
          }
        })
        .catch(() => {
          this.handleEventDisconnect();
        });
    }, delay);
    this.reconnectTimer.unref();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private cleanupEventSocket(): void {
    if (this.eventSocket) {
      this.eventSocket.removeAllListeners();
      this.eventSocket.destroy();
      this.eventSocket = null;
    }
    this.eventBuffer = "";
  }
}

// ---------- Backend 2: Sway / wlroots Binary i3-ipc & wlr-layer-shell ----------

export const I3_IPC_MAGIC = "i3-ipc" as const;
const I3_IPC_MAGIC_BUF = Buffer.from(I3_IPC_MAGIC, "ascii");
export const I3_IPC_HEADER_BYTES = 14 as const;
const MAX_I3_IPC_PAYLOAD_BYTES = 8 * 1024 * 1024;

export const I3_IPC_MSG_TYPE = {
  RUN_COMMAND: 0,
  GET_WORKSPACES: 1,
  SUBSCRIBE: 2,
  GET_OUTPUTS: 3,
  GET_TREE: 4,
  GET_MARKS: 5,
  GET_BAR_CONFIG: 6,
  GET_VERSION: 7,
} as const;

export const I3_IPC_EVENT_TYPE = {
  WORKSPACE: 0x80000000,
  OUTPUT: 0x80000001,
  MODE: 0x80000002,
  WINDOW: 0x80000003,
  SHUTDOWN: 0x80000006,
} as const;

export interface I3IpcFrame {
  readonly type: number;
  readonly payload: string;
}

/** Encodes a binary `i3-ipc` wire frame (`"i3-ipc"` + uint32 LE length + uint32 LE type + UTF-8 payload). */
export function encodeI3IpcMessage(type: number, payload = ""): Buffer {
  const payloadBuf = Buffer.from(payload, "utf8");
  const frame = Buffer.allocUnsafe(I3_IPC_HEADER_BYTES + payloadBuf.length);
  I3_IPC_MAGIC_BUF.copy(frame, 0);
  frame.writeUInt32LE(payloadBuf.length >>> 0, 6);
  frame.writeUInt32LE(type >>> 0, 10);
  payloadBuf.copy(frame, I3_IPC_HEADER_BYTES);
  return frame;
}

/** Decodes zero or more complete `i3-ipc` frames from a byte stream buffer, returning unconsumed trailing bytes. */
export function decodeI3IpcFrames(buffer: Buffer): { frames: I3IpcFrame[]; remainder: Buffer } {
  const frames: I3IpcFrame[] = [];
  let offset = 0;

  while (buffer.length - offset >= I3_IPC_HEADER_BYTES) {
    if (!buffer.subarray(offset, offset + 6).equals(I3_IPC_MAGIC_BUF)) {
      throw new Error("Invalid i3-ipc magic header.");
    }
    const payloadLength = buffer.readUInt32LE(offset + 6);
    if (payloadLength > MAX_I3_IPC_PAYLOAD_BYTES) {
      throw new Error("i3-ipc payload length exceeded safety ceiling.");
    }
    const totalLength = I3_IPC_HEADER_BYTES + payloadLength;
    if (buffer.length - offset < totalLength) break;

    const msgType = buffer.readUInt32LE(offset + 10);
    const payload = buffer.toString("utf8", offset + I3_IPC_HEADER_BYTES, offset + totalLength);
    frames.push({ type: msgType, payload });
    offset += totalLength;
  }

  return {
    frames,
    remainder: offset > 0 ? buffer.subarray(offset) : buffer,
  };
}

// ---------- wlr-layer-shell Overlay Anchor Descriptors ----------

export type WlrLayerShellLayer = "background" | "bottom" | "top" | "overlay";
export type WlrLayerShellKeyboardInteractivity = "none" | "exclusive" | "on-demand";
export type WlrLayerShellAnchorEdge = "top" | "bottom" | "left" | "right";
export type WlrLayerShellRole =
  | "companion-perch"
  | "subtitles-bottom-center"
  | "coach-fullscreen-clickthrough";

export interface WlrLayerShellDescriptor {
  readonly protocol: "zwlr_layer_shell_v1";
  readonly role: WlrLayerShellRole;
  readonly namespace: string;
  readonly layer: WlrLayerShellLayer;
  readonly anchor: readonly WlrLayerShellAnchorEdge[];
  readonly exclusiveZone: number;
  readonly margin: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  };
  readonly keyboardInteractivity: WlrLayerShellKeyboardInteractivity;
  readonly clickThrough: boolean;
  readonly inputRegion: readonly InputRect[];
  readonly usesVisualSetShape: false;
}

/**
 * Builds an input-only `zwlr_layer_shell_v1` overlay descriptor for wlroots compositors
 * (Sway, River, Wayfire, Labwc, Hyprland):
 * - `"subtitles-bottom-center"`: bottom-anchored, click-through (`inputRegion: []`), `keyboardInteractivity: "none"`.
 * - `"coach-fullscreen-clickthrough"`: all-edge fullscreen overlay (`exclusiveZone: -1`), empty input region, zero focus theft.
 * - `"companion-perch"`: top-left positioned companion overlay with caller-supplied padded input regions.
 */
export function buildWlrLayerShellDescriptor(
  role: WlrLayerShellRole,
  options?: {
    bottomMarginPx?: number;
    x?: number;
    y?: number;
    clickThrough?: boolean;
    inputRegion?: readonly InputRect[];
  },
): WlrLayerShellDescriptor {
  if (role === "subtitles-bottom-center") {
    const bottomMargin = Math.max(8, Math.round(finiteNumber(options?.bottomMarginPx, 48)));
    return {
      protocol: "zwlr_layer_shell_v1",
      role,
      namespace: "astra-navi-subtitles",
      layer: "overlay",
      anchor: ["bottom"],
      exclusiveZone: 0,
      margin: { top: 0, right: 0, bottom: bottomMargin, left: 0 },
      keyboardInteractivity: "none",
      clickThrough: true,
      inputRegion: [],
      usesVisualSetShape: false,
    };
  }

  if (role === "coach-fullscreen-clickthrough") {
    return {
      protocol: "zwlr_layer_shell_v1",
      role,
      namespace: "astra-navi-coach-overlay",
      layer: "overlay",
      anchor: ["top", "bottom", "left", "right"],
      exclusiveZone: -1,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
      keyboardInteractivity: "none",
      clickThrough: true,
      inputRegion: [],
      usesVisualSetShape: false,
    };
  }

  const left = Math.max(0, validateBoundedCoordinate(options?.x ?? 0) ?? 0);
  const top = Math.max(0, validateBoundedCoordinate(options?.y ?? 0) ?? 0);
  const clickThrough = options?.clickThrough === true;
  return {
    protocol: "zwlr_layer_shell_v1",
    role: "companion-perch",
    namespace: "astra-navi-companion",
    layer: "top",
    anchor: ["top", "left"],
    exclusiveZone: 0,
    margin: { top, right: 0, bottom: 0, left: left },
    keyboardInteractivity: clickThrough ? "none" : "on-demand",
    clickThrough,
    inputRegion: clickThrough ? [] : (options?.inputRegion ?? []).map((r) => ({ ...r })),
    usesVisualSetShape: false,
  };
}

export function parseSwayOutputs(rawJson: string): PerchDisplay[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const displays: PerchDisplay[] = [];
  for (let i = 0; i < parsed.length; i += 1) {
    const entry = parsed[i];
    if (!entry || typeof entry !== "object") continue;
    const o = entry as Record<string, unknown>;
    if (o["active"] === false) continue;
    const rect = o["rect"] as Record<string, unknown> | undefined;
    if (!rect || typeof rect !== "object") continue;
    const w = Math.round(finiteNumber(rect["width"], 0));
    const h = Math.round(finiteNumber(rect["height"], 0));
    if (w <= 0 || h <= 0) continue;
    const x = Math.round(finiteNumber(rect["x"], 0));
    const y = Math.round(finiteNumber(rect["y"], 0));
    const scale = finiteNumber(o["scale"], 1);
    const bounds: PerchRect = { x, y, width: w, height: h };
    const name = typeof o["name"] === "string" && o["name"].trim() ? o["name"].trim() : `output-${i}`;
    displays.push({
      id: name,
      workArea: { ...bounds },
      bounds,
      scaleFactor: scale > 0 ? scale : 1,
      primary: displays.length === 0,
    });
  }
  return displays;
}

interface ParsedSwayContainer {
  readonly conId: number;
  readonly rawApp: string;
  readonly rawTitle: string;
  readonly focused: boolean;
  readonly activeWindow: WaylandActiveWindow;
}

function parseSwayContainerNode(
  node: Record<string, unknown>,
  outputName: string | null,
): ParsedSwayContainer | null {
  const conId = normalizeSwayConId(Number(node["id"]));
  if (conId === null) return null;
  const rectObj = node["rect"] as Record<string, unknown> | undefined;
  if (!rectObj || typeof rectObj !== "object") return null;
  const width = Math.round(finiteNumber(rectObj["width"], 0));
  const height = Math.round(finiteNumber(rectObj["height"], 0));
  if (width <= 0 || height <= 0) return null;
  const x = Math.round(finiteNumber(rectObj["x"], 0));
  const y = Math.round(finiteNumber(rectObj["y"], 0));

  const winProps = node["window_properties"] as Record<string, unknown> | undefined;
  const app =
    (typeof node["app_id"] === "string" && node["app_id"].trim()) ||
    (typeof winProps?.["class"] === "string" && winProps["class"].trim()) ||
    "";
  const rawTitle = typeof node["name"] === "string" ? node["name"] : "";
  const redacted = redactCompositorWindowTitle(app, rawTitle);

  const fsMode = finiteNumber(node["fullscreen_mode"], 0);
  const typeStr = typeof node["type"] === "string" ? node["type"] : "";
  const visible = node["visible"];

  const activeWindow: WaylandActiveWindow = {
    id: String(conId),
    app,
    title: redacted.title,
    privateInKwin: redacted.isPrivate,
    pid: Math.trunc(finiteNumber(node["pid"], -1)),
    fullScreen: fsMode > 0,
    minimized: visible === false,
    maximized: false,
    dialog: typeStr === "floating_con" && Boolean(winProps?.["transient_for"]),
    normalWindow: true,
    displayId: outputName,
    rect: { x, y, width, height },
  };

  return {
    conId,
    rawApp: app,
    rawTitle,
    focused: node["focused"] === true,
    activeWindow,
  };
}

function walkSwayTree(
  node: unknown,
  currentOutput: string | null,
  out: ParsedSwayContainer[],
): void {
  if (!node || typeof node !== "object") return;
  const rec = node as Record<string, unknown>;
  const nodeType = typeof rec["type"] === "string" ? rec["type"] : "";
  const nextOutput =
    nodeType === "output" && typeof rec["name"] === "string" && rec["name"] !== "__i3"
      ? rec["name"]
      : currentOutput;

  const isLeafWindow =
    (nodeType === "con" || nodeType === "floating_con") &&
    (typeof rec["pid"] === "number" ||
      typeof rec["app_id"] === "string" ||
      typeof rec["window"] === "number");
  if (isLeafWindow) {
    const parsed = parseSwayContainerNode(rec, nextOutput);
    if (parsed) out.push(parsed);
  }

  for (const key of ["nodes", "floating_nodes"] as const) {
    const children = rec[key];
    if (Array.isArray(children)) {
      for (const child of children) {
        walkSwayTree(child, nextOutput, out);
      }
    }
  }
}

export interface SwayWlrootsPerchBridgeOptions {
  appId: string;
  title: string;
  ownPid?: number;
  ownApps?: readonly string[];
  env?: NodeJS.ProcessEnv;
  socketPath?: string;
  ipcTimeoutMs?: number;
  reconnectInitialMs?: number;
  reconnectMaxMs?: number;
  maxReconnectAttempts?: number;
  onEvent(event: WaylandCompositorEvent): void;
}

/**
 * Native Node binary `i3-ipc` bridge for Sway and wlroots compositors implementing Sway IPC,
 * paired with `zwlr_layer_shell_v1` overlay descriptors. Zero shell exec (`swaymsg` is never
 * spawned) and zero idle polling.
 */
export class SwayWlrootsPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "sway-wlroots" as const;
  readonly usesVisualSetShape = false as const;

  private readonly options: SwayWlrootsPerchBridgeOptions;
  private readonly ownPid: number;
  private readonly ownApps: readonly string[];
  private readonly socketPath: string | null;
  private readonly ipcTimeoutMs: number;
  private readonly reconnectInitialMs: number;
  private readonly reconnectMaxMs: number;
  private readonly maxReconnectAttempts: number;

  private started = false;
  private stopping = false;
  private eventSocket: Socket | null = null;
  private eventIncoming: Buffer = Buffer.alloc(0);
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private readonly activeCommandSockets = new Set<Socket>();

  private companionConId: number | null = null;
  private companionRect: PerchRect | null = null;
  private displays: PerchDisplay[] = [];
  private lastActive: WaylandActiveWindow | null = null;

  private moveInFlight = false;
  private queuedMove: { x: number; y: number } | null = null;
  private refreshInFlight: Promise<void> | null = null;
  private refreshPendingType: WaylandCompositorEvent["type"] | null = null;

  constructor(options: SwayWlrootsPerchBridgeOptions) {
    this.options = options;
    this.ownPid = options.ownPid ?? process.pid;
    this.ownApps = (options.ownApps ?? DEFAULT_OWN_APPS).map((a) => a.toLowerCase());
    const envSock = ((options.env ?? process.env)["SWAYSOCK"] ?? "").trim();
    this.socketPath = options.socketPath ?? (envSock && posix.isAbsolute(envSock) ? envSock : null);
    this.ipcTimeoutMs = Math.max(100, options.ipcTimeoutMs ?? DEFAULT_IPC_TIMEOUT_MS);
    this.reconnectInitialMs = Math.max(10, options.reconnectInitialMs ?? DEFAULT_RECONNECT_INITIAL_MS);
    this.reconnectMaxMs = Math.max(this.reconnectInitialMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
    this.maxReconnectAttempts = Math.max(0, options.maxReconnectAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS);
  }

  get running(): boolean {
    return this.started && !this.stopping;
  }

  get degradationMode(): WaylandDegradationMode {
    return this.socketPath ? "native-compositor" : "portal-only";
  }

  getOverlayDescriptor(
    role: WlrLayerShellRole,
    options?: {
      bottomMarginPx?: number;
      x?: number;
      y?: number;
      clickThrough?: boolean;
      inputRegion?: readonly InputRect[];
    },
  ): WlrLayerShellDescriptor {
    return buildWlrLayerShellDescriptor(role, options);
  }

  async start(): Promise<boolean> {
    if (this.started) return true;
    if (!this.socketPath) return false;
    this.stopping = false;
    this.reconnectAttempts = 0;

    try {
      await this.connectAndSubscribeEvents();
      this.started = true;
      await this.refreshSnapshot("init", true);
      return true;
    } catch {
      this.cleanupEventSocket();
      this.started = false;
      return false;
    }
  }

  sendMove(x: number, y: number): void {
    if (!this.running) return;
    const nx = validateBoundedCoordinate(x);
    const ny = validateBoundedCoordinate(y);
    if (nx === null || ny === null) return;
    this.queuedMove = { x: nx, y: ny };
    void this.drainMoveQueue();
  }

  sendRestore(x: number, y: number): void {
    this.sendMove(x, y);
  }

  async setCompanionLayer(keepAbove: boolean): Promise<boolean> {
    if (!this.running || this.companionConId === null) return false;
    const cmd = buildSwayLayerCommand(this.companionConId, keepAbove);
    if (!cmd) return false;
    try {
      const reply = await this.sendIpcRequest(I3_IPC_MSG_TYPE.RUN_COMMAND, cmd);
      const parsed = JSON.parse(reply.payload) as unknown;
      return Array.isArray(parsed) && parsed.every((item) => (item as { success?: boolean })?.success === true);
    } catch {
      return false;
    }
  }

  async stop(restoreTo?: { x: number; y: number } | null): Promise<void> {
    if (!this.started && !this.eventSocket && !this.reconnectTimer) return;
    this.stopping = true;
    this.started = false;
    this.queuedMove = null;
    this.clearReconnectTimer();
    this.cleanupEventSocket();

    if (restoreTo && this.companionConId !== null) {
      const cmd = buildSwayMoveCommand(this.companionConId, restoreTo.x, restoreTo.y);
      if (cmd) {
        await this.sendIpcRequest(
          I3_IPC_MSG_TYPE.RUN_COMMAND,
          cmd,
          Math.min(this.ipcTimeoutMs, 600),
        ).catch(() => undefined);
      }
    }

    for (const sock of this.activeCommandSockets) {
      sock.destroy();
    }
    this.activeCommandSockets.clear();
  }

  /** Sends one binary `i3-ipc` request and resolves with its single reply frame. */
  sendIpcRequest(type: number, payload = "", timeoutMs = this.ipcTimeoutMs): Promise<I3IpcFrame> {
    const path = this.socketPath;
    if (!path) return Promise.reject(new Error("Sway socket path is unavailable."));

    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      this.activeCommandSockets.add(socket);
      let incoming: Buffer = Buffer.alloc(0);
      let settled = false;

      const finish = (err: Error | null, frame?: I3IpcFrame): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeCommandSockets.delete(socket);
        socket.destroy();
        if (err) reject(err);
        else if (frame) resolve(frame);
        else reject(new Error("Sway IPC connection closed without reply."));
      };

      const timer = setTimeout(() => {
        finish(new Error("Sway IPC request timed out."));
      }, timeoutMs);
      timer.unref();

      socket.once("connect", () => {
        socket.write(encodeI3IpcMessage(type, payload));
      });
      socket.on("data", (chunk: Buffer) => {
        incoming = incoming.length > 0 ? Buffer.concat([incoming, chunk]) : chunk;
        try {
          const decoded = decodeI3IpcFrames(incoming);
          incoming = decoded.remainder;
          const first = decoded.frames[0];
          if (first) {
            finish(null, first);
          }
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });
      socket.once("error", (err) => finish(err));
      socket.once("close", () => {
        if (!settled) finish(new Error("Sway IPC socket closed before reply."));
      });
    });
  }

  private connectAndSubscribeEvents(): Promise<void> {
    const path = this.socketPath;
    if (!path) return Promise.reject(new Error("Sway socket path is unavailable."));

    return new Promise((resolve, reject) => {
      const socket = createConnection({ path });
      let subscribed = false;
      let incoming: Buffer = Buffer.alloc(0);

      const timer = setTimeout(() => {
        if (!subscribed) {
          socket.destroy();
          reject(new Error("Timed out subscribing to Sway IPC events."));
        }
      }, this.ipcTimeoutMs);
      timer.unref();

      socket.once("connect", () => {
        socket.write(
          encodeI3IpcMessage(
            I3_IPC_MSG_TYPE.SUBSCRIBE,
            JSON.stringify(["window", "workspace", "output"]),
          ),
        );
      });

      socket.on("data", (chunk: Buffer) => {
        if (this.stopping) return;
        if (!subscribed) {
          incoming = incoming.length > 0 ? Buffer.concat([incoming, chunk]) : chunk;
          try {
            const decoded = decodeI3IpcFrames(incoming);
            incoming = decoded.remainder;
            for (const frame of decoded.frames) {
              if (!subscribed && frame.type === I3_IPC_MSG_TYPE.SUBSCRIBE) {
                const ack = JSON.parse(frame.payload) as { success?: boolean };
                if (ack?.success !== true) {
                  clearTimeout(timer);
                  socket.destroy();
                  reject(new Error("Sway refused IPC event subscription."));
                  return;
                }
                subscribed = true;
                clearTimeout(timer);
                this.eventSocket = socket;
                this.eventIncoming = incoming;
                this.reconnectAttempts = 0;
                resolve();
              } else if (subscribed) {
                this.handleEventFrame(frame);
              }
            }
          } catch (err) {
            clearTimeout(timer);
            socket.destroy();
            reject(err instanceof Error ? err : new Error(String(err)));
          }
          return;
        }

        this.eventIncoming =
          this.eventIncoming.length > 0 ? Buffer.concat([this.eventIncoming, chunk]) : chunk;
        try {
          const decoded = decodeI3IpcFrames(this.eventIncoming);
          this.eventIncoming = decoded.remainder;
          for (const frame of decoded.frames) {
            this.handleEventFrame(frame);
          }
        } catch {
          this.cleanupEventSocket();
          this.handleEventDisconnect();
        }
      });

      socket.on("error", (err) => {
        clearTimeout(timer);
        if (!subscribed) {
          socket.destroy();
          reject(err);
          return;
        }
        this.handleEventDisconnect();
      });

      socket.on("close", () => {
        clearTimeout(timer);
        if (this.eventSocket === socket) {
          this.eventSocket = null;
        }
        if (subscribed) {
          this.handleEventDisconnect();
        }
      });
    });
  }

  private handleEventFrame(frame: I3IpcFrame): void {
    if (!this.running) return;
    if (frame.type === I3_IPC_EVENT_TYPE.OUTPUT) {
      this.scheduleRefresh("screens");
      return;
    }
    if (frame.type === I3_IPC_EVENT_TYPE.WORKSPACE) {
      this.scheduleRefresh("active");
      return;
    }
    if (frame.type === I3_IPC_EVENT_TYPE.WINDOW) {
      let parsed: Record<string, unknown> | null;
      try {
        parsed = JSON.parse(frame.payload) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
      const change = typeof parsed?.["change"] === "string" ? parsed["change"] : "";
      const container = parsed?.["container"] as Record<string, unknown> | undefined;

      if (container && typeof container === "object") {
        const parsedCon = parseSwayContainerNode(container, null);
        if (parsedCon) {
          if (
            isCompanionMatch(
              { pid: parsedCon.activeWindow.pid, app: parsedCon.rawApp, title: parsedCon.rawTitle },
              this.ownPid,
              this.options.appId,
              this.options.title,
            )
          ) {
            this.companionConId = parsedCon.conId;
            this.companionRect = { ...parsedCon.activeWindow.rect };
            if (change === "move" || change === "floating") {
              this.emitCurrent("companion", false);
              return;
            }
          } else if (
            change === "focus" ||
            change === "move" ||
            change === "title" ||
            change === "fullscreen_mode"
          ) {
            if (!isOwnAppWindow(parsedCon.activeWindow, this.ownPid, this.ownApps)) {
              this.lastActive = parsedCon.activeWindow;
              this.emitCurrent(change === "move" ? "geom" : "active", true);
              return;
            }
          }
        }
      }

      if (change === "close") {
        this.scheduleRefresh("active");
      } else if (change === "move") {
        this.scheduleRefresh("geom");
      } else {
        this.scheduleRefresh("active");
      }
      return;
    }
    if (frame.type === I3_IPC_EVENT_TYPE.SHUTDOWN) {
      this.started = false;
      this.cleanupEventSocket();
    }
  }

  private scheduleRefresh(eventType: WaylandCompositorEvent["type"]): void {
    if (!this.running) return;
    if (this.refreshInFlight) {
      if (this.refreshPendingType !== "screens") {
        this.refreshPendingType = eventType;
      }
      return;
    }
    const includeOutputs = eventType === "screens" || eventType === "init" || this.displays.length === 0;
    const run = this.refreshSnapshot(eventType, includeOutputs)
      .catch(() => undefined)
      .finally(() => {
        if (this.refreshInFlight === run) {
          this.refreshInFlight = null;
        }
        const pending = this.refreshPendingType;
        this.refreshPendingType = null;
        if (pending && this.running) {
          this.scheduleRefresh(pending);
        }
      });
    this.refreshInFlight = run;
  }

  private async refreshSnapshot(
    eventType: WaylandCompositorEvent["type"],
    includeOutputs: boolean,
  ): Promise<void> {
    if (this.stopping) return;

    const [outputsFrame, treeFrame] = await Promise.all([
      includeOutputs ? this.sendIpcRequest(I3_IPC_MSG_TYPE.GET_OUTPUTS).catch(() => null) : Promise.resolve(null),
      this.sendIpcRequest(I3_IPC_MSG_TYPE.GET_TREE).catch(() => null),
    ]);
    if (this.stopping) return;

    if (outputsFrame) {
      const displays = parseSwayOutputs(outputsFrame.payload);
      if (displays.length > 0) this.displays = displays;
    }

    if (treeFrame) {
      let root: unknown;
      try {
        root = JSON.parse(treeFrame.payload);
      } catch {
        root = null;
      }
      if (root) {
        const containers: ParsedSwayContainer[] = [];
        walkSwayTree(root, null, containers);

        for (const c of containers) {
          if (
            isCompanionMatch(
              { pid: c.activeWindow.pid, app: c.rawApp, title: c.rawTitle },
              this.ownPid,
              this.options.appId,
              this.options.title,
            )
          ) {
            this.companionConId = c.conId;
            this.companionRect = { ...c.activeWindow.rect };
          }
        }

        const focusedNonOwn = containers.find(
          (c) => c.focused && !isOwnAppWindow(c.activeWindow, this.ownPid, this.ownApps),
        );
        const fallbackNonOwn =
          focusedNonOwn ??
          containers.find(
            (c) =>
              !c.activeWindow.minimized &&
              !isOwnAppWindow(c.activeWindow, this.ownPid, this.ownApps),
          );
        this.lastActive = fallbackNonOwn ? fallbackNonOwn.activeWindow : null;
      }
    }

    this.emitCurrent(eventType, true);
  }

  private emitCurrent(type: WaylandCompositorEvent["type"], includeFull: boolean): void {
    const base: WaylandCompositorEvent = {
      type,
      companionRect: this.companionRect ? { ...this.companionRect } : null,
      userDragging: false,
      cursor: null,
    };
    if (includeFull) {
      base.displays = this.displays.map((d) => ({
        ...d,
        workArea: { ...d.workArea },
        ...(d.bounds ? { bounds: { ...d.bounds } } : {}),
      }));
      base.desktopSize = computeDesktopSizeFromDisplays(this.displays);
      base.active = this.lastActive ? { ...this.lastActive, rect: { ...this.lastActive.rect } } : null;
    }
    this.options.onEvent(base);
  }

  private async drainMoveQueue(): Promise<void> {
    if (this.moveInFlight || !this.running) return;
    this.moveInFlight = true;
    try {
      while (this.queuedMove && this.running) {
        const next = this.queuedMove;
        this.queuedMove = null;
        if (this.companionConId === null) {
          await this.refreshSnapshot("companion", false).catch(() => undefined);
        }
        if (this.companionConId === null) break;
        const cmd = buildSwayMoveCommand(this.companionConId, next.x, next.y);
        if (!cmd) continue;
        await this.sendIpcRequest(I3_IPC_MSG_TYPE.RUN_COMMAND, cmd).catch(() => undefined);
        if (this.companionRect) {
          this.companionRect = { ...this.companionRect, x: next.x, y: next.y };
        }
      }
    } finally {
      this.moveInFlight = false;
    }
  }

  private handleEventDisconnect(): void {
    if (this.stopping || !this.started) return;
    if (this.reconnectTimer !== null) return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.started = false;
      return;
    }
    const delay = Math.min(
      this.reconnectMaxMs,
      this.reconnectInitialMs * 2 ** this.reconnectAttempts,
    );
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopping || !this.started) return;
      void this.connectAndSubscribeEvents()
        .then(() => {
          if (this.running) {
            this.scheduleRefresh("init");
          }
        })
        .catch(() => {
          this.handleEventDisconnect();
        });
    }, delay);
    this.reconnectTimer.unref();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private cleanupEventSocket(): void {
    if (this.eventSocket) {
      this.eventSocket.removeAllListeners();
      this.eventSocket.destroy();
      this.eventSocket = null;
    }
    this.eventIncoming = Buffer.alloc(0);
  }
}

// ---------- Backend 3: Optional GNOME 48–50 Shell Extension (`app.astranavi.WindowBridge`) ----------

export const GNOME_WINDOW_BRIDGE_SERVICE = "app.astranavi.WindowBridge" as const;
export const GNOME_WINDOW_BRIDGE_PATH = "/app/astranavi/WindowBridge" as const;
export const GNOME_WINDOW_BRIDGE_INTERFACE = "app.astranavi.WindowBridge" as const;

export interface GnomeExtensionPerchBridgeOptions {
  appId: string;
  title: string;
  ownPid?: number;
  env?: NodeJS.ProcessEnv;
  /** Refresh interval (ms) while actively connected to the extension; `0` disables timer (poll-on-demand). */
  pollIntervalMs?: number;
  ipcTimeoutMs?: number;
  onEvent(event: WaylandCompositorEvent): void;
}

function parsePerchRect(raw: unknown): PerchRect | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const x = validateBoundedCoordinate(Number(r["x"]));
  const y = validateBoundedCoordinate(Number(r["y"]));
  const width = Math.round(finiteNumber(r["width"], 0));
  const height = Math.round(finiteNumber(r["height"], 0));
  if (x === null || y === null || width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function parseGnomeActivePayload(
  rawJson: string,
): {
  active: WaylandActiveWindow | null;
  companionRect: PerchRect | null;
  cursor: PerchPoint | null;
  displays: PerchDisplay[];
  desktopSize: { width: number; height: number };
  userDragging: boolean;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;

  const companionRect = parsePerchRect(rec["companionRect"]);
  let cursor: PerchPoint | null = null;
  if (rec["cursor"] && typeof rec["cursor"] === "object") {
    const c = rec["cursor"] as Record<string, unknown>;
    const cx = validateBoundedCoordinate(Number(c["x"]));
    const cy = validateBoundedCoordinate(Number(c["y"]));
    if (cx !== null && cy !== null) cursor = { x: cx, y: cy };
  }

  const displays: PerchDisplay[] = [];
  if (Array.isArray(rec["displays"])) {
    for (let i = 0; i < rec["displays"].length; i += 1) {
      const item = rec["displays"][i];
      if (!item || typeof item !== "object") continue;
      const d = item as Record<string, unknown>;
      const workArea = parsePerchRect(d["workArea"]);
      const bounds = parsePerchRect(d["bounds"]) ?? workArea;
      if (!workArea) continue;
      const scale = finiteNumber(d["scaleFactor"], 1);
      displays.push({
        id: typeof d["id"] === "string" && d["id"].trim() ? d["id"].trim() : `monitor-${i}`,
        workArea,
        ...(bounds ? { bounds } : {}),
        scaleFactor: scale > 0 ? scale : 1,
        primary: d["primary"] === true || i === 0,
      });
    }
  }

  let active: WaylandActiveWindow | null = null;
  if (rec["active"] && typeof rec["active"] === "object") {
    const a = rec["active"] as Record<string, unknown>;
    const rect = parsePerchRect(a["rect"]);
    if (rect) {
      const app = typeof a["app"] === "string" ? a["app"] : "";
      const rawTitle = typeof a["title"] === "string" ? a["title"] : "";
      // Defense-in-depth: redact BOTH in GNOME Shell extension AND on bridge intake.
      const extensionFlaggedPrivate =
        a["privateInCompositor"] === true || a["privateInKwin"] === true;
      const redacted = redactCompositorWindowTitle(app, rawTitle);
      const isPriv = extensionFlaggedPrivate || redacted.isPrivate;
      active = {
        id: typeof a["id"] === "string" && a["id"] ? a["id"] : "gnome-active",
        app,
        title: isPriv ? PRIVATE_WINDOW_TITLE : redacted.title,
        privateInKwin: isPriv,
        pid: Math.trunc(finiteNumber(a["pid"], -1)),
        fullScreen: a["fullScreen"] === true,
        minimized: a["minimized"] === true,
        maximized: a["maximized"] === true,
        dialog: a["dialog"] === true,
        normalWindow: a["normalWindow"] !== false,
        displayId: typeof a["displayId"] === "string" ? a["displayId"] : null,
        rect,
      };
    }
  }

  let desktopSize = computeDesktopSizeFromDisplays(displays);
  if (rec["desktopSize"] && typeof rec["desktopSize"] === "object") {
    const ds = rec["desktopSize"] as Record<string, unknown>;
    const dw = Math.round(finiteNumber(ds["width"], 0));
    const dh = Math.round(finiteNumber(ds["height"], 0));
    if (dw > 0 && dh > 0) desktopSize = { width: dw, height: dh };
  }

  return {
    active,
    companionRect,
    cursor,
    displays,
    desktopSize,
    userDragging: rec["userDragging"] === true,
  };
}

/**
 * Persistent D-Bus (`openSessionBus()`) client for the optional minimal auditable GNOME 48–50
 * Shell extension (`app.astranavi.WindowBridge`).
 *
 * Gracefully degrades to `"portal-only"` with zero crash and zero log spam when the extension is
 * not installed or disabled.
 */
export class GnomeExtensionPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "gnome-extension" as const;
  readonly usesVisualSetShape = false as const;

  private readonly options: GnomeExtensionPerchBridgeOptions;
  private readonly pollIntervalMs: number;
  private readonly ipcTimeoutMs: number;

  private bus: SessionBus | null = null;
  private started = false;
  private stopping = false;
  private mode: WaylandDegradationMode = "portal-only";
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private moveInFlight = false;
  private queuedMove: { x: number; y: number } | null = null;
  private lastSnapshotKey = "";

  constructor(options: GnomeExtensionPerchBridgeOptions) {
    this.options = options;
    const rawPoll = options.pollIntervalMs ?? 250;
    this.pollIntervalMs = rawPoll <= 0 ? 0 : Math.max(50, Math.round(rawPoll));
    this.ipcTimeoutMs = Math.max(100, options.ipcTimeoutMs ?? DEFAULT_IPC_TIMEOUT_MS);
  }

  get running(): boolean {
    return this.started && !this.stopping && this.bus !== null;
  }

  get degradationMode(): WaylandDegradationMode {
    return this.mode;
  }

  async start(): Promise<boolean> {
    if (this.started) return true;
    this.stopping = false;
    let bus: SessionBus;
    try {
      bus = await openSessionBus(this.options.env, this.ipcTimeoutMs);
    } catch {
      this.mode = "portal-only";
      return false;
    }

    try {
      const [owner] = await bus.call(
        DBUS_SERVICE,
        DBUS_PATH,
        DBUS_INTERFACE,
        "GetNameOwner",
        "s",
        [GNOME_WINDOW_BRIDGE_SERVICE],
        { timeoutMs: this.ipcTimeoutMs },
      );
      if (typeof owner !== "string" || !owner.trim()) {
        bus.close();
        this.mode = "portal-only";
        return false;
      }

      this.bus = bus;
      this.started = true;
      this.mode = "native-compositor";
      await this.setCompanionLayer(true, true).catch(() => false);
      await this.pollActiveWindow("init");

      if (this.pollIntervalMs > 0 && this.running) {
        this.pollTimer = setInterval(() => {
          if (!this.running) return;
          void this.pollActiveWindow("active");
        }, this.pollIntervalMs);
        this.pollTimer.unref();
      }
      return true;
    } catch {
      bus.close();
      this.bus = null;
      this.started = false;
      this.mode = "portal-only";
      return false;
    }
  }

  sendMove(x: number, y: number): void {
    if (!this.running) return;
    const nx = validateBoundedCoordinate(x);
    const ny = validateBoundedCoordinate(y);
    if (nx === null || ny === null) return;
    this.queuedMove = { x: nx, y: ny };
    void this.drainMoveQueue();
  }

  sendRestore(x: number, y: number): void {
    this.sendMove(x, y);
  }

  sendPoll(): void {
    if (!this.running) return;
    void this.pollActiveWindow("active");
  }

  async setCompanionLayer(keepAbove: boolean, skipTaskbar: boolean): Promise<boolean> {
    if (!this.bus || this.stopping) return false;
    try {
      const [applied] = await this.bus.call(
        GNOME_WINDOW_BRIDGE_SERVICE,
        GNOME_WINDOW_BRIDGE_PATH,
        GNOME_WINDOW_BRIDGE_INTERFACE,
        "SetCompanionLayer",
        "bb",
        [Boolean(keepAbove), Boolean(skipTaskbar)],
        { timeoutMs: this.ipcTimeoutMs },
      );
      return applied === true;
    } catch {
      return false;
    }
  }

  async stop(restoreTo?: { x: number; y: number } | null): Promise<void> {
    if (!this.started && !this.bus && !this.pollTimer) return;
    this.stopping = true;
    this.started = false;
    this.queuedMove = null;
    this.stopPollTimer();

    const bus = this.bus;
    if (bus && restoreTo) {
      const nx = validateBoundedCoordinate(restoreTo.x);
      const ny = validateBoundedCoordinate(restoreTo.y);
      if (nx !== null && ny !== null) {
        await bus
          .call(
            GNOME_WINDOW_BRIDGE_SERVICE,
            GNOME_WINDOW_BRIDGE_PATH,
            GNOME_WINDOW_BRIDGE_INTERFACE,
            "MoveCompanionWindow",
            "ii",
            [nx, ny],
            { timeoutMs: Math.min(this.ipcTimeoutMs, 600) },
          )
          .catch(() => undefined);
      }
    }

    this.bus = null;
    if (bus) {
      bus.close();
    }
  }

  private async pollActiveWindow(eventType: WaylandCompositorEvent["type"]): Promise<void> {
    if (!this.bus || this.stopping) return;
    try {
      const [rawJson] = await this.bus.call(
        GNOME_WINDOW_BRIDGE_SERVICE,
        GNOME_WINDOW_BRIDGE_PATH,
        GNOME_WINDOW_BRIDGE_INTERFACE,
        "GetActiveWindow",
        "",
        [],
        { timeoutMs: this.ipcTimeoutMs },
      );
      if (this.stopping || typeof rawJson !== "string") return;
      const parsed = parseGnomeActivePayload(rawJson);
      if (!parsed) return;

      const snapshotKey = JSON.stringify({
        active: parsed.active,
        companionRect: parsed.companionRect,
        cursor: parsed.cursor,
        userDragging: parsed.userDragging,
      });
      if (eventType !== "init" && snapshotKey === this.lastSnapshotKey) {
        return;
      }
      this.lastSnapshotKey = snapshotKey;

      this.options.onEvent({
        type: eventType,
        companionRect: parsed.companionRect,
        userDragging: parsed.userDragging,
        cursor: parsed.cursor,
        displays: parsed.displays,
        desktopSize: parsed.desktopSize,
        active: parsed.active,
      });
    } catch {
      // Extension unloaded or session bus closed -> degrade quietly to portal-only.
      this.stopPollTimer();
      this.started = false;
      this.mode = "portal-only";
      if (this.bus) {
        this.bus.close();
        this.bus = null;
      }
    }
  }

  private async drainMoveQueue(): Promise<void> {
    if (this.moveInFlight || !this.running) return;
    this.moveInFlight = true;
    try {
      while (this.queuedMove && this.running && this.bus) {
        const next = this.queuedMove;
        this.queuedMove = null;
        await this.bus
          .call(
            GNOME_WINDOW_BRIDGE_SERVICE,
            GNOME_WINDOW_BRIDGE_PATH,
            GNOME_WINDOW_BRIDGE_INTERFACE,
            "MoveCompanionWindow",
            "ii",
            [next.x, next.y],
            { timeoutMs: this.ipcTimeoutMs },
          )
          .catch(() => undefined);
      }
    } finally {
      this.moveInFlight = false;
    }
  }

  private stopPollTimer(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}

// ---------- KWin Wrapper & X11 EWMH Descriptor Bridge ----------

class KwinRegistryPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "kwin-wayland" as const;
  readonly degradationMode = "native-compositor" as const;
  readonly usesVisualSetShape = false as const;
  private readonly inner: KwinPerchBridge;

  constructor(options: WaylandPerchBridgeCreateOptions) {
    if (!options.scriptDir) {
      throw new Error("KWin Wayland perch bridge requires scriptDir.");
    }
    this.inner = new KwinPerchBridge({
      appId: options.appId,
      title: options.title,
      ownPid: options.ownPid,
      scriptDir: options.scriptDir,
      env: options.env,
      onEvent: options.onEvent,
    });
  }

  get running(): boolean {
    return this.inner.running;
  }

  start(): Promise<boolean> {
    return this.inner.start();
  }

  sendMove(x: number, y: number): void {
    this.inner.sendMove(x, y);
  }

  sendRestore(x: number, y: number): void {
    this.inner.sendRestore(x, y);
  }

  sendPoll(): void {
    this.inner.sendPoll();
  }

  stop(restoreTo?: { x: number; y: number } | null): Promise<void> {
    return this.inner.stop(restoreTo);
  }
}

class X11EwmhStubPerchBridge implements WaylandCompositorPerchBridge {
  readonly compositorKind = "x11-ewmh" as const;
  readonly degradationMode = "x11-bounds" as const;
  readonly usesVisualSetShape = false as const;
  private started = false;

  get running(): boolean {
    return this.started;
  }

  async start(): Promise<boolean> {
    this.started = true;
    return true;
  }

  sendMove(): void {
    // X11 uses Electron BrowserWindow.setBounds directly via WindowPerchController.
  }

  sendRestore(): void {
    // X11 uses Electron BrowserWindow.setBounds directly via WindowPerchController.
  }

  async stop(): Promise<void> {
    this.started = false;
  }
}

// ---------- Input-Only Click-Through Composition ----------

/**
 * Coordinates compositor click-through strictly via `LinuxInputRegionController`
 * (`wl_surface.set_input_region` on Wayland / `XShapeCombineRectangles(..., ShapeInput)` on X11)
 * with `usesVisualSetShape: false` — never invoking `BrowserWindow.setShape()`.
 */
export class WaylandInputClickThroughCoordinator {
  readonly usesVisualSetShape = false as const;
  private readonly controller: LinuxInputRegionController;
  private readonly ownsController: boolean;

  constructor(options?: {
    controller?: LinuxInputRegionController | null;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    x11WindowId?: number | null;
    x11Bridge?: X11ShapeInputBridge | null;
    waylandBridge?: WaylandInputRegionBridge | null;
    throttleMs?: number;
    now?: () => number;
  }) {
    if (options?.controller) {
      this.controller = options.controller;
      this.ownsController = false;
    } else {
      this.controller = new LinuxInputRegionController({
        backend: createLinuxInputRegionBackend({
          env: options?.env,
          platform: options?.platform,
          x11WindowId: options?.x11WindowId,
          x11Bridge: options?.x11Bridge,
          waylandBridge: options?.waylandBridge,
        }),
        throttleMs: options?.throttleMs,
        now: options?.now,
      });
      this.ownsController = true;
    }
  }

  setDodgePassThrough(passThrough: boolean): void {
    this.controller.setFullPassThrough(passThrough);
  }

  updateSilhouette(sources: LinuxInputRegionSources): InputRect[] {
    return this.controller.updateFromSources(sources);
  }

  clear(): void {
    this.controller.clear();
  }

  flush(): void {
    this.controller.flush();
  }

  diagnostics(): LinuxInputRegionDiagnostics {
    return this.controller.diagnostics();
  }

  dispose(): void {
    if (this.ownsController) {
      this.controller.dispose();
    }
  }
}

// ---------- Extensible WaylandCompositorBridge Registry ----------

const BUILTIN_DESCRIPTORS: readonly WaylandCompositorBridgeDescriptor[] = [
  {
    kind: "kwin-wayland",
    displayName: "KWin Wayland",
    eventDriven: true,
    supportsLayerShell: false,
    usesVisualSetShape: false,
    createBridge: (options) => new KwinRegistryPerchBridge(options),
  },
  {
    kind: "hyprland-ipc",
    displayName: "Hyprland IPC",
    eventDriven: true,
    supportsLayerShell: true,
    usesVisualSetShape: false,
    createBridge: (options) =>
      new HyprlandIpcPerchBridge({
        appId: options.appId,
        title: options.title,
        ownPid: options.ownPid,
        ownApps: options.ownApps,
        env: options.env,
        commandSocketPath: options.hyprlandSocketPath,
        eventSocketPath: options.hyprlandEventSocketPath,
        onEvent: options.onEvent,
      }),
  },
  {
    kind: "sway-wlroots",
    displayName: "Sway/wlroots IPC",
    eventDriven: true,
    supportsLayerShell: true,
    usesVisualSetShape: false,
    createBridge: (options) =>
      new SwayWlrootsPerchBridge({
        appId: options.appId,
        title: options.title,
        ownPid: options.ownPid,
        ownApps: options.ownApps,
        env: options.env,
        socketPath: options.swaySocketPath,
        onEvent: options.onEvent,
      }),
  },
  {
    kind: "gnome-extension",
    displayName: "GNOME Shell Extension",
    eventDriven: false,
    supportsLayerShell: false,
    usesVisualSetShape: false,
    createBridge: (options) =>
      new GnomeExtensionPerchBridge({
        appId: options.appId,
        title: options.title,
        ownPid: options.ownPid,
        env: options.env,
        pollIntervalMs: options.gnomePollIntervalMs,
        onEvent: options.onEvent,
      }),
  },
  {
    kind: "x11-ewmh",
    displayName: "X11 EWMH",
    eventDriven: false,
    supportsLayerShell: false,
    usesVisualSetShape: false,
    createBridge: () => new X11EwmhStubPerchBridge(),
  },
];

export class WaylandCompositorBridgeRegistry {
  private readonly backends = new Map<WaylandCompositorBackendKind, WaylandCompositorBridgeDescriptor>();

  constructor(descriptors: readonly WaylandCompositorBridgeDescriptor[] = BUILTIN_DESCRIPTORS) {
    for (const descriptor of descriptors) {
      this.backends.set(descriptor.kind, descriptor);
    }
  }

  register(descriptor: WaylandCompositorBridgeDescriptor): void {
    this.backends.set(descriptor.kind, descriptor);
  }

  has(kind: WaylandCompositorBackendKind): boolean {
    return this.backends.has(kind);
  }

  get(kind: WaylandCompositorBackendKind): WaylandCompositorBridgeDescriptor | undefined {
    return this.backends.get(kind);
  }

  list(): WaylandCompositorBridgeDescriptor[] {
    return [...this.backends.values()];
  }

  detect(
    env: NodeJS.ProcessEnv = process.env,
    platform: NodeJS.Platform = process.platform,
  ): WaylandCompositorDetection {
    return detectWaylandCompositor(env, platform);
  }

  createForKind(
    kind: WaylandCompositorBackendKind,
    options: WaylandPerchBridgeCreateOptions,
  ): WaylandCompositorPerchBridge | null {
    const descriptor = this.backends.get(kind);
    if (!descriptor) return null;
    return descriptor.createBridge(options);
  }

  createForEnvironment(
    options: WaylandPerchBridgeCreateOptions,
    platform: NodeJS.Platform = process.platform,
  ): {
    detection: WaylandCompositorDetection;
    bridge: WaylandCompositorPerchBridge | null;
  } {
    const detection = this.detect(options.env ?? process.env, platform);
    if (!detection.kind) {
      return { detection, bridge: null };
    }
    const bridge = this.createForKind(detection.kind, options);
    return { detection, bridge };
  }
}

export const defaultWaylandCompositorBridgeRegistry = new WaylandCompositorBridgeRegistry();

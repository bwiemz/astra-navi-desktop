import { posix } from "node:path";
import { PRIVATE_WINDOW_TITLE } from "../../core/desktop.ts";
import {
  CANONICAL_BANKING_WINDOW_TITLE_RE,
  CANONICAL_SENSITIVE_WINDOW_TITLE_RE,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "../../core/privacyDefaults.ts";
import type { PerchDisplay } from "../../shared/windowPerching.ts";
import type { WaylandCompositorDetection } from "./types.ts";

export const DEFAULT_OWN_APPS = [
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

export const MAX_EVENT_LINE_BYTES = 256 * 1024;
export const MAX_SOCKET_RESPONSE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_IPC_TIMEOUT_MS = 2_000;
export const DEFAULT_RECONNECT_INITIAL_MS = 200;
export const DEFAULT_RECONNECT_MAX_MS = 5_000;
export const DEFAULT_RECONNECT_MAX_ATTEMPTS = 8;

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

export function isCompanionMatch(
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

export function isOwnAppWindow(
  win: { pid: number; app: string },
  ownPid: number,
  ownApps: readonly string[],
): boolean {
  if (ownPid > 0 && win.pid === ownPid) return true;
  const appLower = win.app.trim().toLowerCase();
  if (!appLower) return false;
  return ownApps.some((own) => appLower === own || appLower.endsWith(`.${own}`));
}

export function computeDesktopSizeFromDisplays(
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

export function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

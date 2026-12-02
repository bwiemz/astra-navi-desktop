import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PORTAL_BUS_NAME = "org.freedesktop.portal.Desktop";
export const PORTAL_OBJECT_PATH = "/org/freedesktop/portal/desktop";

export const PORTAL_INTERFACES = {
  ScreenCast: "org.freedesktop.portal.ScreenCast",
  GlobalShortcuts: "org.freedesktop.portal.GlobalShortcuts",
  RemoteDesktop: "org.freedesktop.portal.RemoteDesktop",
} as const;

export const IMPL_PORTAL_INTERFACES = {
  ScreenCast: "org.freedesktop.impl.portal.ScreenCast",
  GlobalShortcuts: "org.freedesktop.impl.portal.GlobalShortcuts",
  RemoteDesktop: "org.freedesktop.impl.portal.RemoteDesktop",
} as const;

export const SCREENCAST_SOURCE_TYPES = {
  MONITOR: 1,
  WINDOW: 2,
  VIRTUAL: 4,
} as const;

export const SCREENCAST_CURSOR_MODES = {
  HIDDEN: 1,
  EMBEDDED: 2,
  METADATA: 4,
} as const;

export const REMOTE_DESKTOP_DEVICE_TYPES = {
  KEYBOARD: 1,
  POINTER: 2,
  TOUCHSCREEN: 4,
} as const;

export type WaylandCompositor =
  | "gnome"
  | "hyprland"
  | "sway"
  | "kde"
  | "wlroots-other"
  | "unknown";

export type PortalInterfaceName = keyof typeof PORTAL_INTERFACES;

export interface PortalInterfaceCapability {
  name: PortalInterfaceName;
  dbusInterface: string;
  available: boolean;
  version: number | null;
  sourceTypes?: number | null;
  cursorModes?: number | null;
  deviceTypes?: number | null;
  supportsPersistMode?: boolean;
  reason: string | null;
  fallbackHint: string | null;
}

export interface XdgPortalCapabilities {
  portalDaemonAvailable: boolean;
  compositor: WaylandCompositor;
  desktop: string;
  sessionType: string;
  isWayland: boolean;
  isFlatpak: boolean;
  detectedBackends: string[];
  screenCast: PortalInterfaceCapability;
  globalShortcuts: PortalInterfaceCapability;
  remoteDesktop: PortalInterfaceCapability;
  notices: string[];
}

export interface GlobalShortcutSpec {
  id: string;
  description: string;
  preferredTrigger?: string;
}

export type PortalOperationResult<T> =
  | {
      ok: true;
      portal: PortalInterfaceName;
      compositor: WaylandCompositor;
      data: T;
    }
  | {
      ok: false;
      unsupported: boolean;
      portal: PortalInterfaceName;
      compositor: WaylandCompositor;
      reason: string;
      fallbackHint: string | null;
    };

export type DbusCommandRunner = (
  program: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<string>;

const defaultRunner: DbusCommandRunner = async (program, args, timeoutMs = 4_000) => {
  const { stdout } = await execFileAsync(program, args, {
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 2 * 1024 * 1024,
  });
  return stdout;
};

/** Classifies the active Linux desktop session and Wayland compositor from environment variables. */
export function detectWaylandCompositor(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): {
  compositor: WaylandCompositor;
  desktop: string;
  sessionType: string;
  isWayland: boolean;
  isFlatpak: boolean;
} {
  const desktop =
    (env["XDG_CURRENT_DESKTOP"] ?? env["DESKTOP_SESSION"] ?? "unknown").trim() || "unknown";
  const rawSession = (env["XDG_SESSION_TYPE"] ?? "").trim().toLowerCase();
  const isWayland =
    rawSession === "wayland" ||
    Boolean(env["WAYLAND_DISPLAY"]) ||
    Boolean(env["HYPRLAND_INSTANCE_SIGNATURE"]) ||
    Boolean(env["SWAYSOCK"]);
  const sessionType = rawSession || (isWayland ? "wayland" : "unknown");
  const isFlatpak = Boolean(env["FLATPAK_ID"]) || exists("/.flatpak-info");

  const upper = desktop.toUpperCase();
  let compositor: WaylandCompositor = "unknown";
  if (upper.includes("HYPRLAND") || Boolean(env["HYPRLAND_INSTANCE_SIGNATURE"])) {
    compositor = "hyprland";
  } else if (upper.includes("SWAY") || Boolean(env["SWAYSOCK"])) {
    compositor = "sway";
  } else if (upper.includes("GNOME") || upper.includes("UBUNTU")) {
    compositor = "gnome";
  } else if (upper.includes("KDE") || upper.includes("PLASMA")) {
    compositor = "kde";
  } else if (/RIVER|WAYFIRE|NIRI|WLROOTS|LABWC/.test(upper)) {
    compositor = "wlroots-other";
  }

  return { compositor, desktop, sessionType, isWayland, isFlatpak };
}

/** Extracts declared D-Bus interface names from Introspectable XML output (`dbus-send` or `busctl`). */
export function parseDbusIntrospectInterfaces(output: string): Set<string> {
  const found = new Set<string>();
  const xmlMatches = output.matchAll(/<interface\s+name="([^"]+)"/g);
  for (const m of xmlMatches) {
    if (m[1]) found.add(m[1]);
  }
  // Also accept `busctl introspect` tabular output (`org.freedesktop.portal.ScreenCast interface - - -`).
  const busctlMatches = output.matchAll(/^([a-zA-Z0-9_.]+)\s+interface\b/gm);
  for (const m of busctlMatches) {
    if (m[1]) found.add(m[1]);
  }
  return found;
}

/** Parses an unsigned 32-bit integer property reply from `busctl get-property` (`u 4`) or `dbus-send` (`uint32 4`). */
export function parseDbusUint32Reply(output: string): number | null {
  const busctlMatch = /^\s*u\s+(\d+)\s*$/m.exec(output);
  if (busctlMatch?.[1]) {
    const val = Number(busctlMatch[1]);
    return Number.isInteger(val) && val >= 0 ? val : null;
  }
  const dbusSendMatch = /\buint32\s+(\d+)\b/.exec(output);
  if (dbusSendMatch?.[1]) {
    const val = Number(dbusSendMatch[1]);
    return Number.isInteger(val) && val >= 0 ? val : null;
  }
  return null;
}

/** Parses a D-Bus object path reply from `busctl call` (`o "/org/..."`) or `dbus-send` (`object path "/org/..."`). */
export function parseDbusObjectPathReply(output: string): string | null {
  const busctlMatch = /\bo\s+"(\/[^"]+)"/.exec(output);
  if (busctlMatch?.[1]) return busctlMatch[1];
  const dbusSendMatch = /object path\s+"(\/[^"]+)"/.exec(output);
  if (dbusSendMatch?.[1]) return dbusSendMatch[1];
  return null;
}

/** Parses running `org.freedesktop.impl.portal.desktop.*` backend names from `ListNames` output. */
export function parsePortalBackendNames(output: string): string[] {
  const matches = output.matchAll(/org\.freedesktop\.impl\.portal\.desktop\.[a-zA-Z0-9_-]+/g);
  const unique = new Set<string>();
  for (const m of matches) {
    unique.add(m[0]);
  }
  return [...unique].sort();
}

/** Extracts a validated non-negative integer PipeWire node ID from ScreenCast portal / `pw-dump` output. */
export function parsePipeWireNodeId(output: string): number | null {
  const jsonMatch = /"node_id"\s*:\s*(\d+)/.exec(output);
  if (jsonMatch?.[1] && /^\d+$/.test(jsonMatch[1])) {
    return Number(jsonMatch[1]);
  }
  const busctlMatch = /\bu\s+(\d+)\b/.exec(output);
  if (busctlMatch?.[1] && /^\d+$/.test(busctlMatch[1])) {
    const n = Number(busctlMatch[1]);
    if (n > 0) return n;
  }
  const uintMatch = /\buint32\s+(\d+)\b/.exec(output);
  if (uintMatch?.[1] && /^\d+$/.test(uintMatch[1])) {
    const n = Number(uintMatch[1]);
    if (n > 0) return n;
  }
  return null;
}

async function dbusIntrospect(
  runner: DbusCommandRunner,
  busName: string,
  objectPath: string,
): Promise<Set<string> | null> {
  try {
    const out = await runner("busctl", ["--user", "introspect", busName, objectPath], 3_000);
    const parsed = parseDbusIntrospectInterfaces(out);
    if (parsed.size > 0) return parsed;
  } catch {
    // Fall back to dbus-send when busctl is unavailable (e.g. minimal containers / non-systemd).
  }
  try {
    const out = await runner(
      "dbus-send",
      [
        "--session",
        "--print-reply",
        `--dest=${busName}`,
        objectPath,
        "org.freedesktop.DBus.Introspectable.Introspect",
      ],
      3_000,
    );
    const parsed = parseDbusIntrospectInterfaces(out);
    return parsed.size > 0 ? parsed : null;
  } catch {
    return null;
  }
}

async function dbusGetUint32Property(
  runner: DbusCommandRunner,
  busName: string,
  objectPath: string,
  iface: string,
  property: string,
): Promise<number | null> {
  try {
    const out = await runner(
      "busctl",
      ["--user", "get-property", busName, objectPath, iface, property],
      3_000,
    );
    const val = parseDbusUint32Reply(out);
    if (val !== null) return val;
  } catch {
    // Fall back to dbus-send.
  }
  try {
    const out = await runner(
      "dbus-send",
      [
        "--session",
        "--print-reply",
        `--dest=${busName}`,
        objectPath,
        "org.freedesktop.DBus.Properties.Get",
        `string:${iface}`,
        `string:${property}`,
      ],
      3_000,
    );
    return parseDbusUint32Reply(out);
  } catch {
    return null;
  }
}

async function dbusListPortalBackends(runner: DbusCommandRunner): Promise<string[]> {
  try {
    const out = await runner(
      "busctl",
      [
        "--user",
        "call",
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
        "ListNames",
      ],
      3_000,
    );
    return parsePortalBackendNames(out);
  } catch {
    // Fall back to dbus-send.
  }
  try {
    const out = await runner(
      "dbus-send",
      [
        "--session",
        "--print-reply",
        "--dest=org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus.ListNames",
      ],
      3_000,
    );
    return parsePortalBackendNames(out);
  } catch {
    return [];
  }
}

function backendSupportsRemoteDesktopHint(
  compositor: WaylandCompositor,
  backends: readonly string[],
  backendImplInterfaces: Map<string, Set<string>>,
): { supported: boolean | null; detail: string } {
  // First check live backend introspection if any active impl portal answered.
  if (backendImplInterfaces.size > 0) {
    for (const [name, ifaces] of backendImplInterfaces.entries()) {
      if (ifaces.has(IMPL_PORTAL_INTERFACES.RemoteDesktop)) {
        return { supported: true, detail: `Backed by ${name}.` };
      }
    }
    // Backends were introspected and NONE implement org.freedesktop.impl.portal.RemoteDesktop.
    const names = [...backendImplInterfaces.keys()].join(", ");
    return {
      supported: false,
      detail: `Active portal backend(s) (${names}) do not implement ${IMPL_PORTAL_INTERFACES.RemoteDesktop}.`,
    };
  }

  // Known compositor/backend matrix when backend introspection wasn't reachable directly.
  const hasGnomeOrKdeBackend = backends.some(
    (b) => b.endsWith(".gnome") || b.endsWith(".kde"),
  );
  if (hasGnomeOrKdeBackend) {
    return { supported: true, detail: "GNOME/KDE portal backend detected." };
  }
  const onlyHyprOrWlr =
    backends.length > 0 &&
    backends.every(
      (b) => b.endsWith(".hyprland") || b.endsWith(".wlr") || b.endsWith(".gtk"),
    );
  if (compositor === "hyprland" || (onlyHyprOrWlr && backends.some((b) => b.endsWith(".hyprland")))) {
    return {
      supported: false,
      detail:
        "xdg-desktop-portal-hyprland does not implement org.freedesktop.portal.RemoteDesktop.",
    };
  }
  if (
    compositor === "sway" ||
    compositor === "wlroots-other" ||
    (onlyHyprOrWlr && backends.some((b) => b.endsWith(".wlr")))
  ) {
    return {
      supported: false,
      detail:
        "xdg-desktop-portal-wlr (Sway/wlroots) does not implement org.freedesktop.portal.RemoteDesktop.",
    };
  }
  return { supported: null, detail: "" };
}

function backendSupportsGlobalShortcutsHint(
  compositor: WaylandCompositor,
  backends: readonly string[],
  backendImplInterfaces: Map<string, Set<string>>,
): { supported: boolean | null; detail: string } {
  if (backendImplInterfaces.size > 0) {
    for (const [name, ifaces] of backendImplInterfaces.entries()) {
      if (ifaces.has(IMPL_PORTAL_INTERFACES.GlobalShortcuts)) {
        return { supported: true, detail: `Backed by ${name}.` };
      }
    }
    const names = [...backendImplInterfaces.keys()].join(", ");
    return {
      supported: false,
      detail: `Active portal backend(s) (${names}) do not implement ${IMPL_PORTAL_INTERFACES.GlobalShortcuts}.`,
    };
  }
  if (
    compositor === "sway" &&
    backends.length > 0 &&
    backends.every((b) => b.endsWith(".wlr") || b.endsWith(".gtk"))
  ) {
    return {
      supported: false,
      detail:
        "xdg-desktop-portal-wlr (Sway) does not implement org.freedesktop.portal.GlobalShortcuts.",
    };
  }
  return { supported: null, detail: "" };
}

function unavailableCapability(
  name: PortalInterfaceName,
  reason: string,
  fallbackHint: string | null,
): PortalInterfaceCapability {
  return {
    name,
    dbusInterface: PORTAL_INTERFACES[name],
    available: false,
    version: null,
    reason,
    fallbackHint,
  };
}

/**
 * Probes Linux `xdg-desktop-portal` capabilities (`ScreenCast`, `GlobalShortcuts`,
 * `RemoteDesktop`) on the user D-Bus session across GNOME, Hyprland, Sway, and KDE.
 * Gracefully degrades when Hyprland/Sway lack `RemoteDesktop` or `GlobalShortcuts`
 * without ever throwing unhandled D-Bus errors.
 */
export async function probeXdgDesktopPortal(options?: {
  env?: NodeJS.ProcessEnv;
  runner?: DbusCommandRunner;
  exists?: (path: string) => boolean;
}): Promise<XdgPortalCapabilities> {
  const runner = options?.runner ?? defaultRunner;
  const session = detectWaylandCompositor(options?.env, options?.exists);

  const [frontendInterfaces, detectedBackends] = await Promise.all([
    dbusIntrospect(runner, PORTAL_BUS_NAME, PORTAL_OBJECT_PATH),
    dbusListPortalBackends(runner),
  ]);

  if (!frontendInterfaces) {
    const reason =
      "xdg-desktop-portal daemon (org.freedesktop.portal.Desktop) is not reachable on the user session bus.";
    return {
      portalDaemonAvailable: false,
      ...session,
      detectedBackends,
      screenCast: unavailableCapability(
        "ScreenCast",
        reason,
        session.isWayland
          ? "Install and start xdg-desktop-portal plus your compositor backend (gnome/hyprland/wlr/kde), or use grim/spectacle."
          : "Use standard X11 screen capture fallback.",
      ),
      globalShortcuts: unavailableCapability(
        "GlobalShortcuts",
        reason,
        "Configure push-to-talk / summon shortcuts inside compositor keybinds or in-app controls.",
      ),
      remoteDesktop: unavailableCapability(
        "RemoteDesktop",
        reason,
        "Desktop input automation degrades cleanly to read-only screen awareness.",
      ),
      notices: [reason],
    };
  }

  // Inspect active compositor portal backends (excluding generic gtk unless alone) so we
  // never falsely report RemoteDesktop/GlobalShortcuts as supported on Hyprland or Sway.
  const backendImplInterfaces = new Map<string, Set<string>>();
  await Promise.all(
    detectedBackends.map(async (busName) => {
      const implIfaces = await dbusIntrospect(runner, busName, PORTAL_OBJECT_PATH);
      if (implIfaces) {
        backendImplInterfaces.set(busName, implIfaces);
      }
    }),
  );

  const [scVersion, scSources, scCursors, gsVersion, rdVersion, rdDevices] = await Promise.all([
    frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast)
      ? dbusGetUint32Property(runner, PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.ScreenCast, "version")
      : Promise.resolve(null),
    frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast)
      ? dbusGetUint32Property(runner, PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.ScreenCast, "AvailableSourceTypes")
      : Promise.resolve(null),
    frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast)
      ? dbusGetUint32Property(runner, PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.ScreenCast, "AvailableCursorModes")
      : Promise.resolve(null),
    frontendInterfaces.has(PORTAL_INTERFACES.GlobalShortcuts)
      ? dbusGetUint32Property(runner, PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.GlobalShortcuts, "version")
      : Promise.resolve(null),
    frontendInterfaces.has(PORTAL_INTERFACES.RemoteDesktop)
      ? dbusGetUint32Property(runner, PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.RemoteDesktop, "version")
      : Promise.resolve(null),
    frontendInterfaces.has(PORTAL_INTERFACES.RemoteDesktop)
      ? dbusGetUint32Property(runner, PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.RemoteDesktop, "AvailableDeviceTypes")
      : Promise.resolve(null),
  ]);

  // 1. ScreenCast
  const screenCastBackendPresent =
    backendImplInterfaces.size === 0 ||
    [...backendImplInterfaces.values()].some((ifaces) =>
      ifaces.has(IMPL_PORTAL_INTERFACES.ScreenCast),
    );
  const screenCastAvailable =
    frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast) &&
    scVersion !== null &&
    scVersion >= 1 &&
    (scSources === null || scSources > 0) &&
    screenCastBackendPresent;
  const screenCast: PortalInterfaceCapability = screenCastAvailable
    ? {
        name: "ScreenCast",
        dbusInterface: PORTAL_INTERFACES.ScreenCast,
        available: true,
        version: scVersion,
        sourceTypes: scSources,
        cursorModes: scCursors,
        supportsPersistMode: scVersion >= 4,
        reason: null,
        fallbackHint: null,
      }
    : unavailableCapability(
        "ScreenCast",
        `Portal ScreenCast is unavailable on ${session.desktop} (${session.compositor}).`,
        "Use grim (Sway/Hyprland) or spectacle (KDE) fallback for screen capture.",
      );

  // 2. GlobalShortcuts
  const gsBackendHint = backendSupportsGlobalShortcutsHint(
    session.compositor,
    detectedBackends,
    backendImplInterfaces,
  );
  const globalShortcutsAvailable =
    frontendInterfaces.has(PORTAL_INTERFACES.GlobalShortcuts) &&
    gsVersion !== null &&
    gsVersion >= 1 &&
    gsBackendHint.supported !== false;
  const globalShortcuts: PortalInterfaceCapability = globalShortcutsAvailable
    ? {
        name: "GlobalShortcuts",
        dbusInterface: PORTAL_INTERFACES.GlobalShortcuts,
        available: true,
        version: gsVersion,
        reason: null,
        fallbackHint: null,
      }
    : unavailableCapability(
        "GlobalShortcuts",
        gsBackendHint.detail ||
          `Portal GlobalShortcuts is not exposed by ${session.desktop} (${session.compositor}).`,
        session.compositor === "sway"
          ? "Bind a Sway bindsym shortcut (e.g. via IPC/CLI) or use in-window controls."
          : "Configure a compositor hotkey or use in-window push-to-talk controls.",
      );

  // 3. RemoteDesktop (gracefully unavailable on Hyprland & Sway!)
  const rdBackendHint = backendSupportsRemoteDesktopHint(
    session.compositor,
    detectedBackends,
    backendImplInterfaces,
  );
  const remoteDesktopAvailable =
    frontendInterfaces.has(PORTAL_INTERFACES.RemoteDesktop) &&
    rdVersion !== null &&
    rdVersion >= 1 &&
    (rdDevices === null || rdDevices > 0) &&
    rdBackendHint.supported !== false;
  const remoteDesktopFallback =
    session.compositor === "hyprland"
      ? "ScreenCast and GlobalShortcuts remain available via xdg-desktop-portal-hyprland; pointer/keyboard injection degrades cleanly to read-only awareness or explicit opt-in uinput/compositor helper."
      : session.compositor === "sway" || session.compositor === "wlroots-other"
        ? "ScreenCast remains available via xdg-desktop-portal-wlr; pointer/keyboard automation degrades cleanly to read-only awareness or opt-in wlroots virtual input."
        : "Desktop input injection degrades cleanly to read-only screen awareness.";
  const remoteDesktop: PortalInterfaceCapability = remoteDesktopAvailable
    ? {
        name: "RemoteDesktop",
        dbusInterface: PORTAL_INTERFACES.RemoteDesktop,
        available: true,
        version: rdVersion,
        deviceTypes: rdDevices,
        supportsPersistMode: rdVersion >= 2,
        reason: null,
        fallbackHint: null,
      }
    : unavailableCapability(
        "RemoteDesktop",
        rdBackendHint.detail ||
          (rdDevices === 0
            ? `Portal RemoteDesktop reports AvailableDeviceTypes=0 on ${session.desktop} (${session.compositor}).`
            : `Portal RemoteDesktop is unavailable on ${session.desktop} (${session.compositor}).`),
        remoteDesktopFallback,
      );

  const notices: string[] = [];
  if (!screenCast.available && screenCast.reason) notices.push(screenCast.reason);
  if (!globalShortcuts.available && globalShortcuts.reason) notices.push(globalShortcuts.reason);
  if (!remoteDesktop.available && remoteDesktop.reason) {
    notices.push(`${remoteDesktop.reason} ${remoteDesktop.fallbackHint ?? ""}`.trim());
  }

  return {
    portalDaemonAvailable: true,
    ...session,
    detectedBackends,
    screenCast,
    globalShortcuts,
    remoteDesktop,
    notices,
  };
}

function generatePortalToken(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function sanitizeToken(token: string): string {
  const cleaned = token.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 64);
  return cleaned.length > 0 ? cleaned : generatePortalToken("astra");
}

/**
 * Capability-gated Linux `xdg-desktop-portal` adapter for `ScreenCast`, `GlobalShortcuts`,
 * and `RemoteDesktop`. Preflights portal capabilities before issuing D-Bus calls so
 * compositors lacking `RemoteDesktop` (e.g. Hyprland, Sway) degrade cleanly without errors.
 */
export class XdgDesktopPortalAdapter {
  private readonly env?: NodeJS.ProcessEnv;
  private readonly runner: DbusCommandRunner;
  private readonly exists?: (path: string) => boolean;
  private cachedCapabilities: XdgPortalCapabilities | null = null;

  constructor(options?: {
    env?: NodeJS.ProcessEnv;
    runner?: DbusCommandRunner;
    exists?: (path: string) => boolean;
  }) {
    this.env = options?.env;
    this.runner = options?.runner ?? defaultRunner;
    this.exists = options?.exists;
  }

  invalidateCache(): void {
    this.cachedCapabilities = null;
  }

  async probe(force = false): Promise<XdgPortalCapabilities> {
    if (!force && this.cachedCapabilities) {
      return this.cachedCapabilities;
    }
    const caps = await probeXdgDesktopPortal({
      env: this.env,
      runner: this.runner,
      exists: this.exists,
    });
    this.cachedCapabilities = caps;
    return caps;
  }

  /** Creates a portal `ScreenCast` session (monitor/window PipeWire capture) when supported. */
  async createScreenCastSession(options?: {
    sourceTypes?: number;
    cursorMode?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
  }): Promise<
    PortalOperationResult<{
      requestPath: string;
      sessionHandleToken: string;
      sourceTypes: number;
      cursorMode: number;
      persistMode: number;
    }>
  > {
    const caps = await this.probe();
    if (!caps.screenCast.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: caps.screenCast.reason ?? "ScreenCast portal is unavailable.",
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }

    const handleToken = generatePortalToken("astra_sc_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_sc_sess");
    const requestedSources =
      options?.sourceTypes ??
      (SCREENCAST_SOURCE_TYPES.MONITOR | SCREENCAST_SOURCE_TYPES.WINDOW);
    const availableSources = caps.screenCast.sourceTypes ?? requestedSources;
    const effectiveSources = (requestedSources & availableSources) || availableSources;
    const cursorMode = options?.cursorMode ?? SCREENCAST_CURSOR_MODES.EMBEDDED;
    const persistMode = caps.screenCast.supportsPersistMode ? (options?.persistMode ?? 2) : 0;

    try {
      const out = await this.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.ScreenCast,
          "CreateSession",
          "a{sv}",
          "2",
          "handle_token",
          "s",
          handleToken,
          "session_handle_token",
          "s",
          sessionHandleToken,
        ],
        5_000,
      );
      const requestPath =
        parseDbusObjectPathReply(out) ??
        `/org/freedesktop/portal/desktop/request/local/${handleToken}`;
      return {
        ok: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        data: {
          requestPath,
          sessionHandleToken,
          sourceTypes: effectiveSources,
          cursorMode,
          persistMode,
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: `ScreenCast CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
  }

  /**
   * Captures a single PNG screen frame via the `ScreenCast` portal + PipeWire (`gst-launch-1.0`).
   * Validates any PipeWire node ID strictly against `/^\d+$/` and returns a clean typed result
   * when the portal or PipeWire frame capture helper is unavailable.
   */
  async captureScreenFrame(
    outPath: string,
    options?: { timeoutMs?: number; sessionToken?: string },
  ): Promise<PortalOperationResult<{ nodeId?: number; outPath: string }>> {
    const caps = await this.probe();
    const session = await this.createScreenCastSession({
      sourceTypes: SCREENCAST_SOURCE_TYPES.MONITOR,
      cursorMode: SCREENCAST_CURSOR_MODES.EMBEDDED,
      persistMode: 2,
      sessionToken: options?.sessionToken,
    });
    if (!session.ok) {
      return session;
    }

    const sessionPath = `/org/freedesktop/portal/desktop/session/astra/${session.data.sessionHandleToken}`;
    const timeoutMs = options?.timeoutMs ?? 8_000;
    try {
      const startOut = await this.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.ScreenCast,
          "Start",
          "osa{sv}",
          sessionPath,
          "",
          "0",
        ],
        timeoutMs,
      );
      const nodeId = parsePipeWireNodeId(startOut);
      if (nodeId === null || !/^\d+$/.test(String(nodeId))) {
        return {
          ok: false,
          unsupported: true,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: "ScreenCast Start did not yield a synchronous PipeWire node ID.",
          fallbackHint:
            caps.screenCast.fallbackHint ??
            "Use grim (wlroots), gnome-screenshot (GNOME), or spectacle (KDE).",
        };
      }

      await this.runner(
        "gst-launch-1.0",
        [
          "-q",
          "pipewiresrc",
          `path=${nodeId}`,
          "num-buffers=1",
          "!",
          "videoconvert",
          "!",
          "pngenc",
          "!",
          "filesink",
          `location=${outPath}`,
        ],
        timeoutMs,
      );
      return {
        ok: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        data: { nodeId, outPath },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: `ScreenCast frame capture failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
  }

  /** Creates a `GlobalShortcuts` portal session to bind global hotkeys on Hyprland/KDE/GNOME 48+. */
  async bindGlobalShortcuts(
    shortcuts: readonly GlobalShortcutSpec[],
    options?: { sessionToken?: string },
  ): Promise<
    PortalOperationResult<{
      requestPath: string;
      sessionHandleToken: string;
      shortcutIds: string[];
    }>
  > {
    const caps = await this.probe();
    if (!caps.globalShortcuts.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        reason: caps.globalShortcuts.reason ?? "GlobalShortcuts portal is unavailable.",
        fallbackHint: caps.globalShortcuts.fallbackHint,
      };
    }

    const validShortcuts = shortcuts
      .map((s) => ({
        id: s.id.trim(),
        description: s.description.trim(),
        preferredTrigger: s.preferredTrigger?.trim(),
      }))
      .filter((s) => s.id.length > 0 && s.description.length > 0);
    if (validShortcuts.length === 0) {
      return {
        ok: false,
        unsupported: false,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        reason: "At least one shortcut with non-empty id and description is required.",
        fallbackHint: null,
      };
    }

    const handleToken = generatePortalToken("astra_gs_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_gs_sess");

    try {
      const out = await this.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.GlobalShortcuts,
          "CreateSession",
          "a{sv}",
          "2",
          "handle_token",
          "s",
          handleToken,
          "session_handle_token",
          "s",
          sessionHandleToken,
        ],
        5_000,
      );
      const requestPath =
        parseDbusObjectPathReply(out) ??
        `/org/freedesktop/portal/desktop/request/local/${handleToken}`;
      return {
        ok: true,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        data: {
          requestPath,
          sessionHandleToken,
          shortcutIds: validShortcuts.map((s) => s.id),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        reason: `GlobalShortcuts CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.globalShortcuts.fallbackHint,
      };
    }
  }

  /**
   * Creates a `RemoteDesktop` portal session on GNOME/KDE. On Hyprland or Sway (where
   * `RemoteDesktop` is not implemented), returns `{ ok: false, unsupported: true }` cleanly
   * without issuing a failing D-Bus call.
   */
  async createRemoteDesktopSession(options?: {
    deviceTypes?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
  }): Promise<
    PortalOperationResult<{
      requestPath: string;
      sessionHandleToken: string;
      deviceTypes: number;
      persistMode: number;
    }>
  > {
    const caps = await this.probe();
    if (!caps.remoteDesktop.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: caps.remoteDesktop.reason ?? "RemoteDesktop portal is unavailable.",
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }

    const handleToken = generatePortalToken("astra_rd_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_rd_sess");
    const requestedDevices =
      options?.deviceTypes ??
      (REMOTE_DESKTOP_DEVICE_TYPES.KEYBOARD | REMOTE_DESKTOP_DEVICE_TYPES.POINTER);
    const availableDevices = caps.remoteDesktop.deviceTypes ?? requestedDevices;
    const effectiveDevices = (requestedDevices & availableDevices) || availableDevices;
    const persistMode = caps.remoteDesktop.supportsPersistMode ? (options?.persistMode ?? 2) : 0;

    try {
      const out = await this.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.RemoteDesktop,
          "CreateSession",
          "a{sv}",
          "2",
          "handle_token",
          "s",
          handleToken,
          "session_handle_token",
          "s",
          sessionHandleToken,
        ],
        5_000,
      );
      const requestPath =
        parseDbusObjectPathReply(out) ??
        `/org/freedesktop/portal/desktop/request/local/${handleToken}`;
      return {
        ok: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        data: {
          requestPath,
          sessionHandleToken,
          deviceTypes: effectiveDevices,
          persistMode,
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: `RemoteDesktop CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
  }

  /** Preflights and prepares a `RemoteDesktop` portal session cleanly without throwing on unsupported compositors. */
  async ensureRemoteDesktopReady(options?: {
    deviceTypes?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
  }): Promise<
    PortalOperationResult<{
      requestPath: string;
      sessionHandleToken: string;
      deviceTypes: number;
      persistMode: number;
    }>
  > {
    return this.createRemoteDesktopSession(options);
  }
}

/** Formats a concise human-readable diagnostic line summarizing portal readiness for UI/selfCheck. */
export function summarizeXdgPortalCapabilities(caps: XdgPortalCapabilities): string {
  if (!caps.portalDaemonAvailable) {
    return `Wayland portal (${caps.compositor}): xdg-desktop-portal unreachable`;
  }
  const tag = (cap: PortalInterfaceCapability): string =>
    cap.available ? `${cap.name}=v${cap.version ?? "?"}` : `${cap.name}=unavailable`;
  const parts = [tag(caps.screenCast), tag(caps.globalShortcuts), tag(caps.remoteDesktop)];
  return `Wayland portal (${caps.compositor}): ${parts.join(", ")}`;
}

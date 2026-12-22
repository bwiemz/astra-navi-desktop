import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  sessionBusAddress,
} from "../../sessionBus.ts";
import {
  IMPL_PORTAL_INTERFACES,
  PORTAL_BUS_NAME,
  PORTAL_INTERFACES,
  PORTAL_OBJECT_PATH,
  defaultRunner,
} from "./constants.ts";
import { PortalDbusConnection } from "./dbusWire.ts";
import type {
  DbusCommandRunner,
  DbusDict,
  PortalDbusClient,
  PortalInterfaceCapability,
  PortalInterfaceName,
  WaylandCompositor,
  WaylandPortalCapabilities,
  XdgPortalCapabilities,
} from "./types.ts";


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

export function extractStreamNodeIds(results: DbusDict): number[] {
  const raw = results["streams"];
  if (!Array.isArray(raw)) return [];
  const ids: number[] = [];
  for (const entry of raw) {
    if (Array.isArray(entry) && typeof entry[0] === "number" && Number.isInteger(entry[0]) && entry[0] > 0) {
      ids.push(entry[0]);
    }
  }
  return ids;
}

interface IntrospectDetails {
  interfaces: Set<string>;
  rawText: string;
}

function hasConnectToEisInIntrospection(rawText: string): boolean {
  return /\bConnectToEIS\b/.test(rawText);
}

async function busIntrospectWithRaw(
  bus: PortalDbusClient,
  busName: string,
  objectPath: string,
): Promise<IntrospectDetails | null> {
  try {
    const [xml] = await bus.call(
      busName,
      objectPath,
      "org.freedesktop.DBus.Introspectable",
      "Introspect",
      "",
      [],
      { timeoutMs: 3_000 },
    );
    if (typeof xml !== "string") return null;
    const parsed = parseDbusIntrospectInterfaces(xml);
    return parsed.size > 0 ? { interfaces: parsed, rawText: xml } : null;
  } catch {
    return null;
  }
}

async function runnerIntrospectWithRaw(
  runner: DbusCommandRunner,
  busName: string,
  objectPath: string,
): Promise<IntrospectDetails | null> {
  try {
    const out = await runner("busctl", ["--user", "introspect", busName, objectPath], 3_000);
    const parsed = parseDbusIntrospectInterfaces(out);
    if (parsed.size > 0) return { interfaces: parsed, rawText: out };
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
    return parsed.size > 0 ? { interfaces: parsed, rawText: out } : null;
  } catch {
    return null;
  }
}

async function busGetUint32Property(
  bus: PortalDbusClient,
  busName: string,
  objectPath: string,
  iface: string,
  property: string,
): Promise<number | null> {
  try {
    const [val] = await bus.call(
      busName,
      objectPath,
      "org.freedesktop.DBus.Properties",
      "Get",
      "ss",
      [iface, property],
      { timeoutMs: 3_000 },
    );
    return typeof val === "number" && Number.isInteger(val) && val >= 0 ? val : null;
  } catch {
    return null;
  }
}

async function busListPortalBackends(bus: PortalDbusClient): Promise<string[]> {
  try {
    const [names] = await bus.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "ListNames", "", [], {
      timeoutMs: 3_000,
    });
    if (!Array.isArray(names)) return [];
    return names
      .filter(
        (name): name is string =>
          typeof name === "string" && name.startsWith("org.freedesktop.impl.portal.desktop."),
      )
      .sort();
  } catch {
    return [];
  }
}

async function runnerGetUint32Property(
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

async function runnerListPortalBackends(runner: DbusCommandRunner): Promise<string[]> {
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
  if (backendImplInterfaces.size > 0) {
    for (const [name, ifaces] of backendImplInterfaces.entries()) {
      if (ifaces.has(IMPL_PORTAL_INTERFACES.RemoteDesktop)) {
        return { supported: true, detail: `Backed by ${name}.` };
      }
    }
    const names = [...backendImplInterfaces.keys()].join(", ");
    return {
      supported: false,
      detail: `Active portal backend(s) (${names}) do not implement ${IMPL_PORTAL_INTERFACES.RemoteDesktop}.`,
    };
  }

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
 * `RemoteDesktop`, `Background`) on the user D-Bus session across GNOME, Hyprland, Sway, and KDE.
 * Prefers a persistent native D-Bus session connection when available, falling back cleanly to
 * the injectable command runner when a test supplies one without a D-Bus socket.
 */
export async function probeXdgDesktopPortal(options?: {
  env?: NodeJS.ProcessEnv;
  runner?: DbusCommandRunner;
  exists?: (path: string) => boolean;
  portalBus?: PortalDbusClient;
  openPortalBus?: () => Promise<PortalDbusClient>;
}): Promise<XdgPortalCapabilities> {
  const env = options?.env ?? process.env;
  const session = detectWaylandCompositor(env, options?.exists);

  let bus: PortalDbusClient | null = options?.portalBus ?? null;
  let ownsBus = false;
  if (!bus && options?.openPortalBus) {
    try {
      bus = await options.openPortalBus();
      ownsBus = true;
    } catch {
      bus = null;
    }
  } else if (!bus && !options?.runner && sessionBusAddress(env) !== null) {
    try {
      bus = await PortalDbusConnection.openFromEnv(env, 2_500);
      ownsBus = true;
    } catch {
      bus = null;
    }
  }

  const runner = options?.runner ?? defaultRunner;

  try {
    const introspectWithRaw = (busName: string, path: string): Promise<IntrospectDetails | null> =>
      bus ? busIntrospectWithRaw(bus, busName, path) : runnerIntrospectWithRaw(runner, busName, path);
    const getUint32 = (
      busName: string,
      path: string,
      iface: string,
      prop: string,
    ): Promise<number | null> =>
      bus
        ? busGetUint32Property(bus, busName, path, iface, prop)
        : runnerGetUint32Property(runner, busName, path, iface, prop);
    const listBackends = (): Promise<string[]> =>
      bus ? busListPortalBackends(bus) : runnerListPortalBackends(runner);

    const [frontendDetails, detectedBackends] = await Promise.all([
      introspectWithRaw(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH),
      listBackends(),
    ]);
    const frontendInterfaces = frontendDetails?.interfaces ?? null;
    const frontendRawXml = frontendDetails?.rawText ?? "";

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
        inputCapture: unavailableCapability(
          "InputCapture",
          reason,
          "Wayland InputCapture portal is unavailable without xdg-desktop-portal.",
        ),
        background: unavailableCapability(
          "Background",
          reason,
          "Use XDG autostart desktop entry in ~/.config/autostart/app.astranavi.Desktop.desktop.",
        ),
        notices: [reason],
      };
    }

    const backendImplInterfaces = new Map<string, Set<string>>();
    await Promise.all(
      detectedBackends.map(async (busName) => {
        const implDetails = await introspectWithRaw(busName, PORTAL_OBJECT_PATH);
        if (implDetails) {
          backendImplInterfaces.set(busName, implDetails.interfaces);
        }
      }),
    );

    const [
      scVersion,
      scSources,
      scCursors,
      gsVersion,
      rdVersion,
      rdDevices,
      icVersion,
      icSupportedCaps,
      bgVersion,
    ] = await Promise.all([
      frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast)
        ? getUint32(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.ScreenCast, "version")
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.ScreenCast,
            "AvailableSourceTypes",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.ScreenCast)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.ScreenCast,
            "AvailableCursorModes",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.GlobalShortcuts)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.GlobalShortcuts,
            "version",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.RemoteDesktop)
        ? getUint32(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.RemoteDesktop, "version")
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.RemoteDesktop)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.RemoteDesktop,
            "AvailableDeviceTypes",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.InputCapture)
        ? getUint32(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.InputCapture, "version")
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.InputCapture)
        ? getUint32(
            PORTAL_BUS_NAME,
            PORTAL_OBJECT_PATH,
            PORTAL_INTERFACES.InputCapture,
            "SupportedCapabilities",
          )
        : Promise.resolve(null),
      frontendInterfaces.has(PORTAL_INTERFACES.Background)
        ? getUint32(PORTAL_BUS_NAME, PORTAL_OBJECT_PATH, PORTAL_INTERFACES.Background, "version")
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
    const connectToEisMethodPresent = hasConnectToEisInIntrospection(frontendRawXml);
    const remoteDesktop: PortalInterfaceCapability = remoteDesktopAvailable
      ? {
          name: "RemoteDesktop",
          dbusInterface: PORTAL_INTERFACES.RemoteDesktop,
          available: true,
          version: rdVersion,
          deviceTypes: rdDevices,
          supportsPersistMode: rdVersion >= 2,
          supportsConnectToEis: connectToEisMethodPresent || rdVersion >= 2,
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

    // 4. InputCapture (`org.freedesktop.portal.InputCapture` / libei barrier capture)
    const inputCaptureBackendPresent =
      backendImplInterfaces.size === 0 ||
      [...backendImplInterfaces.values()].some((ifaces) =>
        ifaces.has(IMPL_PORTAL_INTERFACES.InputCapture),
      );
    const inputCaptureAvailable =
      frontendInterfaces.has(PORTAL_INTERFACES.InputCapture) &&
      icVersion !== null &&
      icVersion >= 1 &&
      (icSupportedCaps === null || icSupportedCaps > 0) &&
      inputCaptureBackendPresent;
    const inputCapture: PortalInterfaceCapability = inputCaptureAvailable
      ? {
          name: "InputCapture",
          dbusInterface: PORTAL_INTERFACES.InputCapture,
          available: true,
          version: icVersion,
          supportedCapabilities: icSupportedCaps,
          reason: null,
          fallbackHint: null,
        }
      : unavailableCapability(
          "InputCapture",
          `Portal InputCapture is unavailable on ${session.desktop} (${session.compositor}).`,
          "InputCapture degrades cleanly when the compositor lacks libei / InputCapture portal support.",
        );

    // 5. Background (org.freedesktop.portal.Background for Flatpak autostart/background permission)
    const backgroundAvailable =
      frontendInterfaces.has(PORTAL_INTERFACES.Background) &&
      (bgVersion === null || bgVersion >= 1);
    const background: PortalInterfaceCapability = backgroundAvailable
      ? {
          name: "Background",
          dbusInterface: PORTAL_INTERFACES.Background,
          available: true,
          version: bgVersion ?? 1,
          reason: null,
          fallbackHint: null,
        }
      : unavailableCapability(
          "Background",
          `Portal Background is unavailable on ${session.desktop} (${session.compositor}).`,
          "Use XDG autostart desktop entry in ~/.config/autostart/app.astranavi.Desktop.desktop.",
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
      inputCapture,
      background,
      notices,
    };
  } finally {
    if (ownsBus && bus) {
      bus.close();
    }
  }
}

export function generatePortalToken(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString("hex")}`;
}

export function sanitizeToken(token: string): string {
  const cleaned = token.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 64);
  return cleaned.length > 0 ? cleaned : generatePortalToken("astra");
}

export function sanitizeSessionKeyPart(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
  return cleaned.length > 0 ? cleaned : "default";
}

/** Resolves a stable desktop session identifier for Wayland portal token keying. */
export function resolveWaylandDesktopSessionId(
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): string {
  if (override?.trim()) return sanitizeSessionKeyPart(override);
  const candidate =
    env["XDG_SESSION_ID"] ||
    env["WAYLAND_DISPLAY"] ||
    env["DESKTOP_SESSION"] ||
    env["XDG_CURRENT_DESKTOP"] ||
    "default";
  return sanitizeSessionKeyPart(candidate);
}

/** Builds the canonical `${compositor}:${desktopSessionId}` storage key for `portal-tokens.enc`. */
export function resolveWaylandTokenStorageKey(
  compositor: WaylandCompositor,
  env: NodeJS.ProcessEnv = process.env,
  desktopSessionIdOverride?: string,
): string {
  return `${compositor}:${resolveWaylandDesktopSessionId(env, desktopSessionIdOverride)}`;
}

/**
 * Probes Wayland XDG Desktop Portal capabilities including `ScreenCast`, `GlobalShortcuts`,
 * `RemoteDesktop` (`ConnectToEIS` capability), `org.freedesktop.portal.InputCapture`,
 * and session storage keying (`${compositor}:${desktopSessionId}`).
 */
export async function probeWaylandPortalCapabilitiesImpl(options?: {
  env?: NodeJS.ProcessEnv;
  runner?: DbusCommandRunner;
  exists?: (path: string) => boolean;
  portalBus?: PortalDbusClient;
  openPortalBus?: () => Promise<PortalDbusClient>;
  desktopSessionId?: string;
}): Promise<WaylandPortalCapabilities> {
  const env = options?.env ?? process.env;
  const base = await probeXdgDesktopPortal(options);
  const desktopSessionId = resolveWaylandDesktopSessionId(env, options?.desktopSessionId);
  const tokenStorageKey = `${base.compositor}:${desktopSessionId}`;
  const rdVersion = base.remoteDesktop.version;
  const methodDetected = base.remoteDesktop.supportsConnectToEis === true;
  const connectToEisAvailable = base.remoteDesktop.available && methodDetected;
  const inputCapture: PortalInterfaceCapability =
    base.inputCapture ??
    unavailableCapability(
      "InputCapture",
      `Portal InputCapture is unavailable on ${base.desktop} (${base.compositor}).`,
      "InputCapture degrades cleanly when the compositor lacks libei / InputCapture portal support.",
    );
  return {
    ...base,
    desktopSessionId,
    tokenStorageKey,
    connectToEis: {
      available: connectToEisAvailable,
      methodDetected,
      remoteDesktopVersion: rdVersion,
      reason: connectToEisAvailable
        ? null
        : base.remoteDesktop.reason ??
          `RemoteDesktop.ConnectToEIS requires RemoteDesktop v2+ with EIS support on ${base.compositor}.`,
    },
    inputCapture,
  };
}

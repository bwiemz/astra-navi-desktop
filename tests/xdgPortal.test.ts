import { describe, expect, it } from "vitest";
import {
  detectWaylandCompositor,
  parseDbusIntrospectInterfaces,
  parseDbusObjectPathReply,
  parseDbusUint32Reply,
  parsePortalBackendNames,
  PORTAL_BUS_NAME,
  PORTAL_INTERFACES,
  probeXdgDesktopPortal,
  REMOTE_DESKTOP_DEVICE_TYPES,
  SCREENCAST_SOURCE_TYPES,
  summarizeXdgPortalCapabilities,
  XdgDesktopPortalAdapter,
  type DbusCommandRunner,
} from "../src/core/platform/xdgPortal.ts";

describe("Phase 4.4: Linux xdg-desktop-portal capability prober & adapter", () => {
  it("detects GNOME, Hyprland, Sway, KDE, wlroots, X11, and Flatpak environments accurately", () => {
    expect(
      detectWaylandCompositor(
        { XDG_CURRENT_DESKTOP: "ubuntu:GNOME", XDG_SESSION_TYPE: "wayland" },
        () => false,
      ),
    ).toMatchObject({ compositor: "gnome", isWayland: true, isFlatpak: false });

    expect(
      detectWaylandCompositor(
        { XDG_CURRENT_DESKTOP: "Hyprland", HYPRLAND_INSTANCE_SIGNATURE: "abc123" },
        () => false,
      ),
    ).toMatchObject({ compositor: "hyprland", isWayland: true });

    expect(
      detectWaylandCompositor(
        { XDG_CURRENT_DESKTOP: "sway", SWAYSOCK: "/run/user/1000/sway-ipc.sock" },
        () => false,
      ),
    ).toMatchObject({ compositor: "sway", isWayland: true });

    expect(
      detectWaylandCompositor(
        { XDG_CURRENT_DESKTOP: "KDE", XDG_SESSION_TYPE: "wayland", FLATPAK_ID: "app.astranavi.Desktop" },
        () => false,
      ),
    ).toMatchObject({ compositor: "kde", isWayland: true, isFlatpak: true });

    expect(
      detectWaylandCompositor(
        { XDG_CURRENT_DESKTOP: "niri", XDG_SESSION_TYPE: "wayland" },
        (p) => p === "/.flatpak-info",
      ),
    ).toMatchObject({ compositor: "wlroots-other", isWayland: true, isFlatpak: true });
  });

  it("parses busctl and dbus-send introspection, uint32 properties, object paths, and portal backend lists", () => {
    const xml = `
      <node>
        <interface name="org.freedesktop.portal.ScreenCast"/>
        <interface name="org.freedesktop.portal.GlobalShortcuts"/>
        <interface name="org.freedesktop.portal.RemoteDesktop"/>
      </node>
    `;
    const fromXml = parseDbusIntrospectInterfaces(xml);
    expect(fromXml.has(PORTAL_INTERFACES.ScreenCast)).toBe(true);
    expect(fromXml.has(PORTAL_INTERFACES.GlobalShortcuts)).toBe(true);
    expect(fromXml.has(PORTAL_INTERFACES.RemoteDesktop)).toBe(true);

    const busctlTable = `
NAME                                 TYPE      SIGNATURE RESULT/VALUE FLAGS
org.freedesktop.portal.ScreenCast    interface -         -            -
org.freedesktop.portal.RemoteDesktop interface -         -            -
`;
    const fromTable = parseDbusIntrospectInterfaces(busctlTable);
    expect(fromTable.has(PORTAL_INTERFACES.ScreenCast)).toBe(true);
    expect(fromTable.has(PORTAL_INTERFACES.RemoteDesktop)).toBe(true);

    expect(parseDbusUint32Reply("u 5\n")).toBe(5);
    expect(parseDbusUint32Reply("   variant       uint32 7\n")).toBe(7);
    expect(parseDbusUint32Reply("invalid")).toBeNull();

    expect(parseDbusObjectPathReply('o "/org/freedesktop/portal/desktop/request/1_42/tok"\n')).toBe(
      "/org/freedesktop/portal/desktop/request/1_42/tok",
    );
    expect(
      parseDbusObjectPathReply('   object path "/org/freedesktop/portal/desktop/request/1_7/abc"\n'),
    ).toBe("/org/freedesktop/portal/desktop/request/1_7/abc");

    expect(
      parsePortalBackendNames(
        'as 3 "org.freedesktop.impl.portal.desktop.hyprland" "org.freedesktop.impl.portal.desktop.gtk" "org.freedesktop.DBus"',
      ),
    ).toEqual([
      "org.freedesktop.impl.portal.desktop.gtk",
      "org.freedesktop.impl.portal.desktop.hyprland",
    ]);
  });

  it("supports ScreenCast, GlobalShortcuts, and RemoteDesktop on GNOME Wayland", async () => {
    const calls: string[] = [];
    const gnomeRunner: DbusCommandRunner = async (program, args) => {
      calls.push(`${program} ${args.join(" ")}`);
      if (program !== "busctl") throw new Error("unexpected tool");
      if (args[1] === "introspect" && args[2] === PORTAL_BUS_NAME) {
        return `
org.freedesktop.portal.ScreenCast interface - - -
org.freedesktop.portal.GlobalShortcuts interface - - -
org.freedesktop.portal.RemoteDesktop interface - - -
`;
      }
      if (args[1] === "introspect" && args[2] === "org.freedesktop.impl.portal.desktop.gnome") {
        return `
org.freedesktop.impl.portal.ScreenCast interface - - -
org.freedesktop.impl.portal.GlobalShortcuts interface - - -
org.freedesktop.impl.portal.RemoteDesktop interface - - -
`;
      }
      if (args[5] === "ListNames") {
        return 'as 2 "org.freedesktop.impl.portal.desktop.gnome" "org.freedesktop.impl.portal.desktop.gtk"';
      }
      if (args[1] === "get-property") {
        const iface = args[4];
        const prop = args[5];
        if (iface === PORTAL_INTERFACES.ScreenCast && prop === "version") return "u 5";
        if (iface === PORTAL_INTERFACES.ScreenCast && prop === "AvailableSourceTypes") return "u 3";
        if (iface === PORTAL_INTERFACES.ScreenCast && prop === "AvailableCursorModes") return "u 7";
        if (iface === PORTAL_INTERFACES.GlobalShortcuts && prop === "version") return "u 1";
        if (iface === PORTAL_INTERFACES.RemoteDesktop && prop === "version") return "u 2";
        if (iface === PORTAL_INTERFACES.RemoteDesktop && prop === "AvailableDeviceTypes") return "u 3";
      }
      if (args[1] === "call" && args[5] === "CreateSession") {
        return 'o "/org/freedesktop/portal/desktop/request/1_10/gnome_req"';
      }
      throw new Error(`unhandled busctl call: ${args.join(" ")}`);
    };

    const adapter = new XdgDesktopPortalAdapter({
      env: { XDG_CURRENT_DESKTOP: "ubuntu:GNOME", XDG_SESSION_TYPE: "wayland" },
      runner: gnomeRunner,
      exists: () => false,
    });

    const caps = await adapter.probe();
    expect(caps.portalDaemonAvailable).toBe(true);
    expect(caps.compositor).toBe("gnome");
    expect(caps.screenCast).toMatchObject({
      available: true,
      version: 5,
      sourceTypes: 3,
      supportsPersistMode: true,
    });
    expect(caps.globalShortcuts).toMatchObject({ available: true, version: 1 });
    expect(caps.remoteDesktop).toMatchObject({
      available: true,
      version: 2,
      deviceTypes: 3,
      supportsPersistMode: true,
    });
    expect(summarizeXdgPortalCapabilities(caps)).toBe(
      "Wayland portal (gnome): ScreenCast=v5, GlobalShortcuts=v1, RemoteDesktop=v2",
    );

    const sc = await adapter.createScreenCastSession({
      sourceTypes: SCREENCAST_SOURCE_TYPES.MONITOR | SCREENCAST_SOURCE_TYPES.WINDOW,
    });
    expect(sc.ok).toBe(true);
    if (sc.ok) {
      expect(sc.data.requestPath).toBe("/org/freedesktop/portal/desktop/request/1_10/gnome_req");
      expect(sc.data.persistMode).toBe(2);
    }

    const gs = await adapter.bindGlobalShortcuts([
      { id: "ptt", description: "Push to talk", preferredTrigger: "LOGO+space" },
    ]);
    expect(gs.ok).toBe(true);
    if (gs.ok) {
      expect(gs.data.shortcutIds).toEqual(["ptt"]);
    }

    const rd = await adapter.createRemoteDesktopSession({
      deviceTypes: REMOTE_DESKTOP_DEVICE_TYPES.KEYBOARD | REMOTE_DESKTOP_DEVICE_TYPES.POINTER,
    });
    expect(rd.ok).toBe(true);
    if (rd.ok) {
      expect(rd.data.deviceTypes).toBe(3);
      expect(rd.data.persistMode).toBe(2);
    }
    expect(calls.some((c) => c.includes("RemoteDesktop CreateSession"))).toBe(true);
  });

  it("gracefully handles Hyprland lacking RemoteDesktop while keeping ScreenCast and GlobalShortcuts working", async () => {
    const remoteDesktopCreateCalls: string[] = [];
    const hyprRunner: DbusCommandRunner = async (program, args) => {
      if (program !== "busctl") throw new Error("unexpected tool");
      if (args[1] === "introspect" && args[2] === PORTAL_BUS_NAME) {
        // Frontend daemon often exports RemoteDesktop statically even when backend lacks it.
        return `
org.freedesktop.portal.ScreenCast interface - - -
org.freedesktop.portal.GlobalShortcuts interface - - -
org.freedesktop.portal.RemoteDesktop interface - - -
`;
      }
      if (args[1] === "introspect" && args[2] === "org.freedesktop.impl.portal.desktop.hyprland") {
        // Real xdg-desktop-portal-hyprland: ScreenCast + GlobalShortcuts ONLY (no RemoteDesktop).
        return `
org.freedesktop.impl.portal.ScreenCast interface - - -
org.freedesktop.impl.portal.GlobalShortcuts interface - - -
`;
      }
      if (args[1] === "introspect" && args[2] === "org.freedesktop.impl.portal.desktop.gtk") {
        return `org.freedesktop.impl.portal.FileChooser interface - - -`;
      }
      if (args[5] === "ListNames") {
        return 'as 2 "org.freedesktop.impl.portal.desktop.hyprland" "org.freedesktop.impl.portal.desktop.gtk"';
      }
      if (args[1] === "get-property") {
        const iface = args[4];
        const prop = args[5];
        if (iface === PORTAL_INTERFACES.ScreenCast && prop === "version") return "u 5";
        if (iface === PORTAL_INTERFACES.ScreenCast && prop === "AvailableSourceTypes") return "u 3";
        if (iface === PORTAL_INTERFACES.ScreenCast && prop === "AvailableCursorModes") return "u 3";
        if (iface === PORTAL_INTERFACES.GlobalShortcuts && prop === "version") return "u 1";
        if (iface === PORTAL_INTERFACES.RemoteDesktop && prop === "version") return "u 2";
        if (iface === PORTAL_INTERFACES.RemoteDesktop && prop === "AvailableDeviceTypes") return "u 0";
      }
      if (args[1] === "call" && args[4] === PORTAL_INTERFACES.RemoteDesktop) {
        remoteDesktopCreateCalls.push(args.join(" "));
        throw new Error("Should not call RemoteDesktop.CreateSession on Hyprland");
      }
      if (args[1] === "call" && args[5] === "CreateSession") {
        return 'o "/org/freedesktop/portal/desktop/request/1_22/hypr_req"';
      }
      throw new Error(`unhandled call: ${args.join(" ")}`);
    };

    const adapter = new XdgDesktopPortalAdapter({
      env: {
        XDG_CURRENT_DESKTOP: "Hyprland",
        XDG_SESSION_TYPE: "wayland",
        HYPRLAND_INSTANCE_SIGNATURE: "sig1",
      },
      runner: hyprRunner,
      exists: () => false,
    });

    const caps = await adapter.probe();
    expect(caps.compositor).toBe("hyprland");
    expect(caps.screenCast.available).toBe(true);
    expect(caps.globalShortcuts.available).toBe(true);
    expect(caps.remoteDesktop.available).toBe(false);
    expect(caps.remoteDesktop.reason).toContain("org.freedesktop.impl.portal.RemoteDesktop");
    expect(caps.remoteDesktop.fallbackHint).toContain("xdg-desktop-portal-hyprland");

    const sc = await adapter.createScreenCastSession();
    expect(sc.ok).toBe(true);

    const gs = await adapter.bindGlobalShortcuts([
      { id: "summon", description: "Summon Astra Navi" },
    ]);
    expect(gs.ok).toBe(true);

    const rd = await adapter.createRemoteDesktopSession();
    expect(rd.ok).toBe(false);
    if (!rd.ok) {
      expect(rd.unsupported).toBe(true);
      expect(rd.portal).toBe("RemoteDesktop");
      expect(rd.compositor).toBe("hyprland");
      expect(rd.fallbackHint).toContain("read-only");
    }
    // Must not issue a doomed D-Bus RemoteDesktop.CreateSession call when unsupported
    expect(remoteDesktopCreateCalls).toHaveLength(0);
  });

  it("handles Sway (xdg-desktop-portal-wlr) ScreenCast-only and falls back to dbus-send when busctl is absent", async () => {
    const dbusSendOnlyRunner: DbusCommandRunner = async (program, args) => {
      if (program === "busctl") throw new Error("ENOENT: busctl not installed");
      if (program === "dbus-send") {
        const dest = args.find((a) => a.startsWith("--dest=")) ?? "";
        const method = args.at(-1) ?? "";
        if (method === "org.freedesktop.DBus.ListNames") {
          return '   string "org.freedesktop.impl.portal.desktop.wlr"';
        }
        if (method === "org.freedesktop.DBus.Introspectable.Introspect") {
          if (dest.includes("org.freedesktop.portal.Desktop")) {
            return '<node><interface name="org.freedesktop.portal.ScreenCast"/></node>';
          }
          if (dest.includes("org.freedesktop.impl.portal.desktop.wlr")) {
            return '<node><interface name="org.freedesktop.impl.portal.ScreenCast"/></node>';
          }
        }
        if (args.includes("org.freedesktop.DBus.Properties.Get")) {
          if (args.includes("string:version")) return "   variant       uint32 4";
          if (args.includes("string:AvailableSourceTypes")) return "   variant       uint32 1";
          if (args.includes("string:AvailableCursorModes")) return "   variant       uint32 3";
        }
      }
      throw new Error(`unhandled: ${program} ${args.join(" ")}`);
    };

    const caps = await probeXdgDesktopPortal({
      env: { XDG_CURRENT_DESKTOP: "sway", XDG_SESSION_TYPE: "wayland" },
      runner: dbusSendOnlyRunner,
      exists: () => false,
    });
    expect(caps.portalDaemonAvailable).toBe(true);
    expect(caps.compositor).toBe("sway");
    expect(caps.screenCast).toMatchObject({
      available: true,
      version: 4,
      sourceTypes: 1,
      supportsPersistMode: true,
    });
    expect(caps.globalShortcuts.available).toBe(false);
    expect(caps.remoteDesktop.available).toBe(false);
    expect(caps.remoteDesktop.fallbackHint).toContain("xdg-desktop-portal-wlr");
  });

  it("degrades cleanly when xdg-desktop-portal daemon is unreachable", async () => {
    const failingRunner: DbusCommandRunner = async () => {
      throw new Error("Failed to connect to user scope bus");
    };
    const adapter = new XdgDesktopPortalAdapter({
      env: { XDG_CURRENT_DESKTOP: "Hyprland", XDG_SESSION_TYPE: "wayland" },
      runner: failingRunner,
      exists: () => false,
    });

    const caps = await adapter.probe();
    expect(caps.portalDaemonAvailable).toBe(false);
    expect(caps.screenCast.available).toBe(false);
    expect(caps.globalShortcuts.available).toBe(false);
    expect(caps.remoteDesktop.available).toBe(false);
    expect(summarizeXdgPortalCapabilities(caps)).toContain("unreachable");

    const sc = await adapter.createScreenCastSession();
    expect(sc.ok).toBe(false);
    if (!sc.ok) expect(sc.unsupported).toBe(true);
  });
});

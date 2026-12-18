import { describe, expect, it, vi } from "vitest";
import {
  actOnWindow,
  desktopLayout,
  detectLinuxWindowBackend,
  parseAtspiWindowsJson,
  parseHyprlandClientsJson,
  parseSwayTreeJson,
  parseXpropGeometry,
  parseXpropRootIds,
  parseXpropWindowProps,
  windowAt,
  type DesktopRunner,
} from "../src/core/desktop.ts";
import { Hands, selectLinuxHandsBackend } from "../src/core/hands.ts";
import { createPlatformAdapter } from "../src/core/platform/adapter.ts";
import { LinuxPlatformAdapter } from "../src/core/platform/linux.ts";
import { XdgDesktopPortalAdapter } from "../src/core/platform/xdgPortal.ts";

describe("Linux X11/Wayland parity, Hands backend selection & LinuxPlatformAdapter", () => {
  it("instantiates LinuxPlatformAdapter without circular Hands recursion and exposes abilities/rest/dispose", async () => {
    const adapter = createPlatformAdapter({
      platform: "linux",
      scriptDir: "/tmp/astra-linux-test",
      handsScript: "/opt/astra/hands/hands.py",
    });
    expect(adapter.platform).toBe("linux");
    expect(adapter).toBeInstanceOf(LinuxPlatformAdapter);

    // Passing a Hands instance that wraps this adapter must throw immediately instead of recursing.
    const outerHands = new Hands({ script: "/opt/astra/hands/hands.py", adapter });
    expect(
      () =>
        new LinuxPlatformAdapter({
          scriptDir: "/tmp/astra-linux-test",
          hands: outerHands,
        }),
    ).toThrow(/Circular/i);

    await expect(adapter.rest?.()).resolves.toBeUndefined();
    adapter.dispose?.();
  });

  it("parses X11 EWMH xprop root, props, geometry, Hyprland, Sway, and AT-SPI2 layouts", () => {
    const root = parseXpropRootIds(
      [
        "_NET_DESKTOP_GEOMETRY(CARDINAL) = 2560, 1440",
        "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x2400007",
        "_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x1c00003, 0x2400007",
      ].join("\n"),
    );
    expect(root.desktopWidth).toBe(2560);
    expect(root.desktopHeight).toBe(1440);
    expect(root.activeWindowId).toBe("0x2400007");
    expect(root.clientIds).toEqual(["0x1c00003", "0x2400007"]);

    const props = parseXpropWindowProps(
      [
        '_NET_WM_NAME(UTF8_STRING) = "Inbox — Firefox"',
        'WM_CLASS(STRING) = "Navigator", "firefox"',
        "_NET_WM_PID(CARDINAL) = 4242",
        "_NET_WM_STATE(ATOM) = _NET_WM_STATE_FULLSCREEN",
        "_NET_WM_WINDOW_TYPE(ATOM) = _NET_WM_WINDOW_TYPE_NORMAL",
      ].join("\n"),
    );
    expect(props).toEqual({
      title: "Inbox — Firefox",
      app: "firefox",
      pid: 4242,
      minimized: false,
      fullScreen: true,
      dialog: false,
      skipWindow: false,
    });

    expect(parseXpropGeometry("Absolute upper-left X:  100\nAbsolute upper-left Y:  50\nWidth: 1200\nHeight: 800\n")).toEqual({
      x: 100,
      y: 50,
      width: 1200,
      height: 800,
    });

    const hypr = parseHyprlandClientsJson(
      JSON.stringify([
        {
          address: "0x55aabb",
          at: [10, 20],
          size: [1000, 700],
          class: "kitty",
          title: "zsh",
          pid: 123,
          focusHistoryID: 0,
          mapped: true,
        },
      ]),
      JSON.stringify([{ x: 0, y: 0, width: 1920, height: 1080 }]),
      "0x55aabb",
    );
    expect(hypr.windows[0]).toMatchObject({ id: "0x55aabb", app: "kitty", active: true, width: 1000 });

    const sway = parseSwayTreeJson(
      JSON.stringify({
        type: "root",
        nodes: [
          {
            id: 77,
            type: "con",
            name: "Alacritty",
            app_id: "Alacritty",
            pid: 999,
            focused: true,
            visible: true,
            rect: { x: 0, y: 0, width: 1280, height: 720 },
          },
        ],
      }),
    );
    expect(sway.windows[0]).toMatchObject({ id: "77", app: "Alacritty", pid: 999, active: true });

    const atspi = parseAtspiWindowsJson(
      JSON.stringify({
        width: 1920,
        height: 1080,
        windows: [
          {
            id: "atspi:555:0",
            title: "Files",
            app: "org.gnome.Nautilus",
            active: true,
            minimized: false,
            pid: 555,
            fullScreen: false,
            dialog: false,
            order: 1,
            x: 50,
            y: 60,
            width: 900,
            height: 600,
          },
        ],
      }),
    );
    expect(atspi.windows).toHaveLength(1);
  });

  it("routes X11 desktopLayout, windowAt, and actOnWindow safely and rejects malformed XIDs", async () => {
    expect(detectLinuxWindowBackend({ XDG_SESSION_TYPE: "x11", DISPLAY: ":0" })).toBe("x11");
    expect(detectLinuxWindowBackend({ HYPRLAND_INSTANCE_SIGNATURE: "abc" })).toBe("hyprland");
    expect(detectLinuxWindowBackend({ SWAYSOCK: "/run/user/1000/sway.sock" })).toBe("sway");
    expect(detectLinuxWindowBackend({ XDG_CURRENT_DESKTOP: "GNOME", WAYLAND_DISPLAY: "wayland-0" })).toBe("wayland-atspi");

    const runner: DesktopRunner = vi.fn(async (program, args) => {
      if (program === "xprop" && args[0] === "-root") {
        return [
          "_NET_DESKTOP_GEOMETRY(CARDINAL) = 1920, 1080",
          "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x2000001",
          "_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x2000001",
        ].join("\n");
      }
      if (program === "python3" && args.includes("0x2000001")) {
        if (args.includes("focus")) return "true";
        return JSON.stringify({ "0x2000001": { x: 100, y: 100, width: 800, height: 600 } });
      }
      if (program === "xprop" && args[0] === "-id") {
        return [
          '_NET_WM_NAME(UTF8_STRING) = "Editor"',
          'WM_CLASS(STRING) = "code", "Code"',
          "_NET_WM_PID(CARDINAL) = 321",
        ].join("\n");
      }
      if (program === "wmctrl") {
        throw new Error("wmctrl missing");
      }
      throw new Error(`Unexpected call: ${program}`);
    });

    const env = { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" };
    const layout = await desktopLayout("/tmp/s", { env, runner });
    expect(layout.windows).toHaveLength(1);
    expect(layout.windows[0]?.id).toBe("0x2000001");

    const hit = await windowAt("/tmp/s", 200, 200, { env, runner });
    expect(hit).toEqual({ id: "0x2000001", app: "Code", title: "Editor" });

    // Malformed XID is rejected without invoking runner.
    expect(await actOnWindow("/tmp/s", "0x123;rm -rf /", "focus", { env, runner })).toBe(false);
    expect(await actOnWindow("/tmp/s", "0x2000001", "focus", { env, runner })).toBe(true);

    // Hyprland rejects "0x0" consistently with X11 normalizeXid while accepting valid hex addresses.
    const hyprRunner: DesktopRunner = vi.fn(async () => "ok");
    const hyprEnv = { HYPRLAND_INSTANCE_SIGNATURE: "sig" };
    expect(await actOnWindow("/tmp/s", "0x0", "focus", { env: hyprEnv, runner: hyprRunner })).toBe(false);
    expect(await actOnWindow("/tmp/s", "0x000", "close", { env: hyprEnv, runner: hyprRunner })).toBe(false);
    expect(hyprRunner).not.toHaveBeenCalled();
    expect(await actOnWindow("/tmp/s", "0x55aabb", "focus", { env: hyprEnv, runner: hyprRunner })).toBe(true);
    expect(hyprRunner).toHaveBeenCalledWith("hyprctl", ["dispatch", "focuswindow", "address:0x55aabb"]);
  });

  it("falls back through Linux screenCapture chain (spectacle -> grim -> portal -> import -> ffmpeg)", async () => {
    const tried: string[] = [];
    const portal = new XdgDesktopPortalAdapter({
      env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
      runner: async () => {
        throw new Error("no portal");
      },
    });
    const adapter = new LinuxPlatformAdapter({
      scriptDir: "/tmp/s",
      handsScript: "/opt/astra/hands/hands.py",
      portal,
      env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
      runner: async (program) => {
        tried.push(program);
        if (program === "import") return { stdout: "" };
        throw new Error(`${program} missing`);
      },
    });

    await adapter.screenCapture.captureScreen("/tmp/out.png");
    expect(tried).toEqual(["spectacle", "import"]);
  });

  it("prefers compiled Rust linux-hands-native by default and honors forcePython and missing-binary fallbacks", async () => {
    expect(
      selectLinuxHandsBackend({
        hasPython: true,
        hasScript: true,
        nativeBin: "/app/hands/linux-hands",
        hasXdotool: false,
        hasWtype: false,
        hasWaylandEis: true,
      }),
    ).toBe("native");

    expect(
      selectLinuxHandsBackend({
        hasPython: true,
        hasScript: true,
        nativeBin: "/app/hands/linux-hands",
        hasXdotool: false,
        hasWtype: false,
        forcePython: true,
      }),
    ).toBe("python");

    expect(
      selectLinuxHandsBackend({
        hasPython: true,
        hasScript: true,
        nativeBin: null,
        hasXdotool: false,
        hasWtype: false,
      }),
    ).toBe("python");
  });
});

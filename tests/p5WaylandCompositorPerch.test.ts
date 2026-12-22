import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { kwinQueryScript, PRIVATE_WINDOW_TITLE } from "../src/core/desktop.ts";
import {
  CANONICAL_BANKING_WINDOW_TITLE_PATTERNS,
  CANONICAL_PRIVATE_APP_NAME_WORDS,
  CANONICAL_PRIVATE_APPS,
  CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS,
} from "../src/core/privacyDefaults.ts";
import {
  DBUS_INTERFACE,
  DBUS_PATH,
  DBUS_SERVICE,
  SessionBus,
} from "../src/core/sessionBus.ts";
import { isPrivate } from "../src/core/watch.ts";
import {
  LinuxInputRegionController,
  WaylandInputRegionBackend,
  type InputRect,
} from "../src/main/linuxInputRegion.ts";
import {
  buildHyprlandMoveCommand,
  buildSwayLayerCommand,
  buildSwayMoveCommand,
  buildWlrLayerShellDescriptor,
  decodeI3IpcFrames,
  defaultWaylandCompositorBridgeRegistry,
  detectWaylandCompositor,
  encodeI3IpcMessage,
  GNOME_WINDOW_BRIDGE_INTERFACE,
  GNOME_WINDOW_BRIDGE_PATH,
  GNOME_WINDOW_BRIDGE_SERVICE,
  GnomeExtensionPerchBridge,
  HyprlandIpcPerchBridge,
  I3_IPC_EVENT_TYPE,
  I3_IPC_HEADER_BYTES,
  I3_IPC_MAGIC,
  I3_IPC_MSG_TYPE,
  isCompositorWindowPrivate,
  normalizeHyprlandAddress,
  normalizeSwayConId,
  parseHyprlandMonitors,
  parseHyprlandSocket2Line,
  parseSwayOutputs,
  redactCompositorWindowTitle,
  resolveHyprlandSocketPaths,
  SwayWlrootsPerchBridge,
  WaylandCompositorBridgeRegistry,
  WaylandInputClickThroughCoordinator,
  type WaylandCompositorEvent,
} from "../src/main/waylandCompositorBridge.ts";
import {
  isWaylandCompositorBackend,
  resolvePerchBackend,
  toSharedPerchBackend,
  WindowPerchController,
} from "../src/main/windowPerching.ts";
import { shouldRunPrivateBus, startPrivateBus, type PrivateBus } from "./helpers/privateBus.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const ROOT = resolve(import.meta.dirname, "..");
const GNOME_EXT_DIR = join(
  ROOT,
  "hands",
  "gnome-shell-extension",
  "astra-navi-window-bridge@astranavi.app",
);

const tempDirs: string[] = [];
const openServers: Server[] = [];

async function makeTempDir(prefix = "astra-p5-wl-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function listenUnixServer(server: Server, socketPath: string): Promise<void> {
  openServers.push(server);
  await new Promise<void>((resolveReady, rejectReady) => {
    server.once("error", rejectReady);
    server.listen(socketPath, () => {
      server.off("error", rejectReady);
      resolveReady();
    });
  });
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolveClosed) => {
    server.close(() => resolveClosed());
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) await closeServer(srv).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 1. Compositor Detection, Registry & resolvePerchBackend
// ============================================================================

describe("P5-3a Deliverable 1: WaylandCompositorBridge detection & registry", () => {
  it("detects Hyprland, Sway, KDE KWin, GNOME, X11, unknown Wayland, and non-Linux cleanly", () => {
    const hypr = detectWaylandCompositor(
      {
        XDG_RUNTIME_DIR: "/run/user/1000",
        HYPRLAND_INSTANCE_SIGNATURE: "abc123_1712345678",
        WAYLAND_DISPLAY: "wayland-1",
        XDG_CURRENT_DESKTOP: "Hyprland",
      },
      "linux",
    );
    expect(hypr.kind).toBe("hyprland-ipc");
    expect(hypr.isWayland).toBe(true);
    expect(hypr.socketPath).toBe("/run/user/1000/hypr/abc123_1712345678/.socket.sock");
    expect(hypr.eventSocketPath).toBe("/run/user/1000/hypr/abc123_1712345678/.socket2.sock");
    expect(resolvePerchBackend({ env: { HYPRLAND_INSTANCE_SIGNATURE: "abc_1", XDG_RUNTIME_DIR: "/run/user/1000" }, platform: "linux" })).toBe("hyprland-ipc");

    const sway = detectWaylandCompositor(
      {
        SWAYSOCK: "/run/user/1000/sway-ipc.1000.42.sock",
        WAYLAND_DISPLAY: "wayland-1",
        XDG_CURRENT_DESKTOP: "sway",
      },
      "linux",
    );
    expect(sway.kind).toBe("sway-wlroots");
    expect(sway.socketPath).toBe("/run/user/1000/sway-ipc.1000.42.sock");
    expect(resolvePerchBackend({ env: { SWAYSOCK: "/run/user/1000/sway.sock" }, platform: "linux" })).toBe("sway-wlroots");

    const kde = detectWaylandCompositor(
      { XDG_CURRENT_DESKTOP: "KDE", XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
      "linux",
    );
    expect(kde.kind).toBe("kwin-wayland");
    expect(resolvePerchBackend({ env: { XDG_CURRENT_DESKTOP: "KDE", XDG_SESSION_TYPE: "wayland" }, platform: "linux" })).toBe("kwin-wayland");

    const gnome = detectWaylandCompositor(
      { XDG_CURRENT_DESKTOP: "ubuntu:GNOME", XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
      "linux",
    );
    expect(gnome.kind).toBe("gnome-extension");
    expect(resolvePerchBackend({ env: { XDG_CURRENT_DESKTOP: "GNOME", WAYLAND_DISPLAY: "wayland-0" }, platform: "linux" })).toBe("gnome-extension");

    const x11 = detectWaylandCompositor(
      { XDG_CURRENT_DESKTOP: "XFCE", XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
      "linux",
    );
    expect(x11.kind).toBe("x11-ewmh");
    expect(x11.degradationMode).toBe("x11-bounds");
    expect(resolvePerchBackend({ env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" }, platform: "linux" })).toBe("electron-bounds");

    const unknownWayland = detectWaylandCompositor(
      { XDG_CURRENT_DESKTOP: "niri", XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1" },
      "linux",
    );
    expect(unknownWayland.kind).toBeNull();
    expect(unknownWayland.degradationMode).toBe("portal-only");
    expect(resolvePerchBackend({ env: { XDG_CURRENT_DESKTOP: "niri", WAYLAND_DISPLAY: "wayland-1" }, platform: "linux" })).toBe("unsupported");

    expect(resolvePerchBackend({ env: {}, platform: "win32" })).toBe("electron-bounds");
    expect(resolvePerchBackend({ env: {}, platform: "darwin" })).toBe("electron-bounds");
    // Hyprland's and Sway's IPC are Unix sockets, which exist only on Linux. Elsewhere nothing
    // selects one, even with a Hyprland or Sway session's variables set, so no bridge that
    // connects to such a socket is ever made there (the live socket tests below run on Linux).
    const linuxCompositorEnv: NodeJS.ProcessEnv = {
      HYPRLAND_INSTANCE_SIGNATURE: "abc123_1712345678",
      XDG_RUNTIME_DIR: "/run/user/1000",
      SWAYSOCK: "/run/user/1000/sway-ipc.1000.42.sock",
      WAYLAND_DISPLAY: "wayland-1",
      XDG_SESSION_TYPE: "wayland",
    };
    for (const platform of ["win32", "darwin"] as const) {
      expect(resolvePerchBackend({ env: linuxCompositorEnv, platform })).toBe("electron-bounds");
      expect(detectWaylandCompositor(linuxCompositorEnv, platform)).toMatchObject({
        kind: null,
        socketPath: null,
        eventSocketPath: null,
      });
      const made = defaultWaylandCompositorBridgeRegistry.createForEnvironment(
        {
          appId: "astra-navi-desktop",
          title: "Astra Navi",
          env: linuxCompositorEnv,
          onEvent: () => undefined,
        },
        platform,
      );
      expect(made.bridge).toBeNull();
    }
    expect(isWaylandCompositorBackend("hyprland-ipc")).toBe(true);
    expect(isWaylandCompositorBackend("sway-wlroots")).toBe(true);
    expect(isWaylandCompositorBackend("gnome-extension")).toBe(true);
    expect(isWaylandCompositorBackend("kwin-wayland")).toBe(true);
    expect(isWaylandCompositorBackend("electron-bounds")).toBe(false);
    expect(toSharedPerchBackend("hyprland-ipc")).toBe("kwin-wayland");
    expect(toSharedPerchBackend("electron-bounds")).toBe("electron-bounds");
    expect(toSharedPerchBackend("unsupported")).toBe("unsupported");
  });

  it("rejects path traversal and control characters in HYPRLAND_INSTANCE_SIGNATURE and registers all 5 canonical backends", () => {
    expect(resolveHyprlandSocketPaths({ HYPRLAND_INSTANCE_SIGNATURE: "../escape", XDG_RUNTIME_DIR: "/run/user/1000" })).toBeNull();
    expect(resolveHyprlandSocketPaths({ HYPRLAND_INSTANCE_SIGNATURE: "a/b", XDG_RUNTIME_DIR: "/run/user/1000" })).toBeNull();
    expect(resolveHyprlandSocketPaths({ HYPRLAND_INSTANCE_SIGNATURE: "a..b", XDG_RUNTIME_DIR: "/run/user/1000" })).toBeNull();
    expect(resolveHyprlandSocketPaths({ HYPRLAND_INSTANCE_SIGNATURE: "sig;rm -rf /", XDG_RUNTIME_DIR: "/run/user/1000" })).toBeNull();

    const kinds = defaultWaylandCompositorBridgeRegistry.list().map((d) => d.kind).sort();
    expect(kinds).toEqual([
      "gnome-extension",
      "hyprland-ipc",
      "kwin-wayland",
      "sway-wlroots",
      "x11-ewmh",
    ]);
    for (const desc of defaultWaylandCompositorBridgeRegistry.list()) {
      expect(desc.usesVisualSetShape).toBe(false);
    }

    const customReg = new WaylandCompositorBridgeRegistry();
    expect(customReg.has("hyprland-ipc")).toBe(true);
    expect(customReg.has("sway-wlroots")).toBe(true);
    expect(customReg.has("gnome-extension")).toBe(true);
  });
});

// ============================================================================
// 2. Privacy Filter Parity (exact KWIN_PRIVACY_FILTER & privacyDefaults.ts match)
// ============================================================================

describe("P5-3a Privacy Redaction Parity with KWIN_PRIVACY_FILTER", () => {
  function kwinPrivateDecisions(cases: readonly [string, string][]): boolean[] {
    let answered = "";
    const script = kwinQueryScript(
      `answer(${JSON.stringify(cases)}.map(function (c) { return privateWindow(c[0], c[1]); }));`,
      { bus: ":1.1", path: "/app/astranavi/WindowAnswer/parity", mark: "m" },
    );
    const sandbox = createContext({
      callDBus: (_b: string, _p: string, _i: string, member: string, ...args: string[]) => {
        if (member === "Answer") answered = args[1] ?? "";
      },
    });
    runInContext(script, sandbox);
    return JSON.parse(answered) as boolean[];
  }

  it("matches KWIN_PRIVACY_FILTER and isPrivate across every canonical private app, word, browsing pattern, banking title, percent encoding, and ordinary window", () => {
    const samples: [string, string][] = [
      ...CANONICAL_PRIVATE_APPS.map((app): [string, string] => [app, "Untitled"]),
      ...CANONICAL_PRIVATE_APPS.map((app): [string, string] => [`org.example.${app.toUpperCase()}`, "Document"]),
      ...CANONICAL_PRIVATE_APP_NAME_WORDS.map((word): [string, string] => [`com.example.${word}`, "Window"]),
      ...CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS.map((pat): [string, string] => ["firefox", `News — ${pat} — Firefox`]),
      ...CANONICAL_BANKING_WINDOW_TITLE_PATTERNS.map((pat): [string, string] => ["chromium", `Accounts | ${pat} — Chromium`]),
      ["chromium", "Sign in – Google Accounts"],
      ["firefox", "news private%20browsing"],
      ["firefox", "news %2570rivate browsing"],
      ["firefox", "50% Incogn%69to"],
      ["firefox", PRIVATE_WINDOW_TITLE],
      // Ordinary non-private windows
      ["org.kde.kate", "notes.md — Kate"],
      ["zookeeper", "cluster monitor"],
      ["Embankment Planner", "river bank survey"],
      ["firefox", "100% done — Browser"],
      ["code", "waylandCompositorBridge.ts — Visual Studio Code"],
    ];

    const kwinResults = kwinPrivateDecisions(samples);
    const bridgeResults = samples.map(([app, title]) => isCompositorWindowPrivate(app, title));
    expect(bridgeResults).toEqual(kwinResults);

    for (let i = 0; i < samples.length; i += 1) {
      const [app, title] = samples[i] ?? ["", ""];
      const redacted = redactCompositorWindowTitle(app, title);
      expect(redacted.isPrivate).toBe(kwinResults[i]);
      if (kwinResults[i]) {
        expect(redacted.title).toBe(PRIVATE_WINDOW_TITLE);
      } else {
        expect(isPrivate({ app, title }, [])).toBe(false);
        expect(redacted.title).toBe(title);
      }
    }
  });
});

// ============================================================================
// 3. Live Unix-Domain Socket Mock Tests — Hyprland IPC
// ============================================================================

/**
 * Hyprland and Sway speak over Unix sockets, and run only on Linux. Windows' `net` takes no
 * socket file for a server (a path there names a named pipe, so `listen` fails with EACCES), and
 * the product never makes these bridges off Linux (the detection test above shows it), so the
 * tests that stand up a live compositor socket run where one can be.
 */
const withUnixSocket = it.skipIf(process.platform === "win32");

describe("P5-3a Hyprland IPC (.socket2.sock + .socket.sock) live Unix-socket tests", () => {
  it("strictly validates addresses and coordinates, rejecting shell and command injection", () => {
    expect(normalizeHyprlandAddress("55a1B2c3")).toBe("0x55a1b2c3");
    expect(normalizeHyprlandAddress("0x55a1b2c3")).toBe("0x55a1b2c3");
    expect(buildHyprlandMoveCommand("0x55a1b2c3", 412.6, -24.2)).toBe(
      "dispatch movewindowpixel exact 413 -24,address:0x55a1b2c3",
    );

    const maliciousAddresses = [
      "",
      "0x123; exec rm -rf /",
      "0x123,exec kitty",
      "0x123\ndispatch exec evil",
      "0x123 | cat /etc/passwd",
      "$(whoami)",
      "0xzzzz",
      "0x" + "a".repeat(25),
    ];
    for (const bad of maliciousAddresses) {
      expect(buildHyprlandMoveCommand(bad, 100, 100), `should reject ${JSON.stringify(bad)}`).toBeNull();
    }
    expect(buildHyprlandMoveCommand("0x55a1", Number.NaN, 100)).toBeNull();
    expect(buildHyprlandMoveCommand("0x55a1", Number.POSITIVE_INFINITY, 100)).toBeNull();
    expect(buildHyprlandMoveCommand("0x55a1", 99_999, 100)).toBeNull();
    expect(buildHyprlandMoveCommand("0x55a1", 100, -99_999)).toBeNull();

    expect(parseHyprlandSocket2Line("activewindowv2>>55a1b2c3\r")).toEqual({
      event: "activewindowv2",
      data: "55a1b2c3",
    });
    expect(parseHyprlandSocket2Line("malformed-line")).toBeNull();

    const parsedMonitors = parseHyprlandMonitors(
      JSON.stringify([
        { id: 0, name: "DP-1", x: 0, y: 0, width: 3840, height: 2160, scale: 1.5, reserved: [0, 32, 0, 0], transform: 0 },
        { id: 1, name: "HDMI-A-1", x: 2560, y: 0, width: 1080, height: 1920, scale: 1, reserved: [0, 0, 0, 0], transform: 1 },
      ]),
    );
    expect(parsedMonitors).toHaveLength(2);
    expect(parsedMonitors[0]).toMatchObject({
      id: "DP-1",
      bounds: { x: 0, y: 0, width: 2560, height: 1440 },
      workArea: { x: 0, y: 32, width: 2560, height: 1408 },
      scaleFactor: 1.5,
      primary: true,
    });
    // Rotated 90deg monitor swaps physical width/height into logical bounds
    expect(parsedMonitors[1]?.bounds).toEqual({ x: 2560, y: 0, width: 1920, height: 1080 });
  });

  withUnixSocket("streams .socket2.sock events with 0% idle polling, queries .socket.sock, moves companion, redacts private windows, handles fullscreen/monitors, and reconnects with bounded backoff", async () => {
    const dir = await makeTempDir("astra-hypr-");
    const cmdSock = join(dir, ".socket.sock");
    const evtSock = join(dir, ".socket2.sock");

    const receivedCommands: string[] = [];
    const eventClients = new Set<Socket>();

    let monitorsPayload = [
      { id: 0, name: "DP-1", x: 0, y: 0, width: 2560, height: 1440, scale: 1, reserved: [0, 30, 0, 0], transform: 0 },
    ];
    let cursorPayload = { x: 120, y: 1100 };
    const companionClient: {
      address: string;
      mapped: boolean;
      hidden: boolean;
      at: [number, number];
      size: [number, number];
      class: string;
      title: string;
      pid: number;
      fullscreen: number;
      floating: boolean;
      monitor: number;
      focusHistoryID: number;
    } = {
      address: "0x55a10001",
      mapped: true,
      hidden: false,
      at: [2240, 980],
      size: [280, 430],
      class: "astra-navi-desktop",
      title: "Astra Navi",
      pid: 7001,
      fullscreen: 0,
      floating: true,
      monitor: 0,
      focusHistoryID: 1,
    };
    let activeClient: Record<string, unknown> = {
      address: "0x55a10002",
      mapped: true,
      hidden: false,
      at: [320, 540],
      size: [1200, 700],
      class: "code",
      title: "notes.ts — Visual Studio Code",
      pid: 7002,
      fullscreen: 0,
      floating: false,
      monitor: 0,
      focusHistoryID: 0,
    };

    const cmdServer = createServer((socket) => {
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const cmd = buf.trim();
        receivedCommands.push(cmd);
        if (cmd === "j/monitors") {
          socket.end(JSON.stringify(monitorsPayload));
        } else if (cmd === "j/activewindow") {
          socket.end(JSON.stringify(activeClient));
        } else if (cmd === "j/cursorpos") {
          socket.end(JSON.stringify(cursorPayload));
        } else if (cmd === "j/clients") {
          socket.end(JSON.stringify([companionClient, activeClient]));
        } else if (cmd.startsWith("dispatch movewindowpixel exact ")) {
          const m = /^dispatch movewindowpixel exact (-?\d+) (-?\d+),address:(0x[0-9a-f]+)$/.exec(cmd);
          if (m?.[1] && m[2] && m[3] === companionClient.address) {
            companionClient.at = [Number(m[1]), Number(m[2])];
          }
          socket.end("ok");
        } else {
          socket.end("ok");
        }
      });
    });

    const evtServer = createServer((socket) => {
      eventClients.add(socket);
      socket.on("close", () => eventClients.delete(socket));
    });

    await listenUnixServer(cmdServer, cmdSock);
    await listenUnixServer(evtServer, evtSock);

    const pushSocket2 = (line: string): void => {
      for (const client of eventClients) {
        client.write(`${line}\n`);
      }
    };

    const recordedEvents: WaylandCompositorEvent[] = [];
    const waylandInputRegions: Array<readonly InputRect[] | null> = [];
    const inputRegion = new LinuxInputRegionController({
      backend: new WaylandInputRegionBackend({
        bridge: {
          setSurfaceInputRegion: (rects) => {
            waylandInputRegions.push(rects);
            return true;
          },
        },
      }),
    });

    const controller = new WindowPerchController({
      backend: "hyprland-ipc",
      wayland: {
        appId: "astra-navi-desktop",
        title: "Astra Navi",
        hyprlandSocketPath: cmdSock,
        hyprlandEventSocketPath: evtSock,
        createBridge: (_kind, onEvent) =>
          new HyprlandIpcPerchBridge({
            appId: "astra-navi-desktop",
            title: "Astra Navi",
            ownPid: 7001,
            commandSocketPath: cmdSock,
            eventSocketPath: evtSock,
            reconnectInitialMs: 25,
            reconnectMaxMs: 60,
            maxReconnectAttempts: 3,
            onEvent: (ev) => {
              recordedEvents.push(ev);
              onEvent(ev);
            },
          }),
      },
      inputRegion,
      getLayout: async () => null,
      getDisplays: () => [],
      getCursorPoint: () => null,
      getStageBounds: () => ({ x: 0, y: 0, width: 280, height: 430 }),
      setStageBounds: () => undefined,
      ownPid: 7001,
    });

    try {
      controller.syncGate({
        enabled: true,
        windowVisible: true,
        windowMode: "floating",
        handsOff: false,
        gameActive: false,
        screenLocked: false,
      });

      // 1. Initial perch onto VS Code titlebar (y = 540 - 430 + 32 = 142) via validated movewindowpixel
      await waitFor(
        () =>
          controller.getStatus().state === "perched" &&
          Math.abs(companionClient.at[1] - (540 - 430 + 32)) <= 2,
        4000,
        "initial Hyprland perch",
      );
      expect(controller.getCompositorBackend()).toBe("hyprland-ipc");
      expect(controller.getStatus().detail).toContain("Hyprland IPC");
      expect(
        receivedCommands.some((c) => c.startsWith("dispatch movewindowpixel exact ") && c.endsWith(",address:0x55a10001")),
      ).toBe(true);

      // 2. Verify 0% idle polling: wait 180ms after settling and verify zero extra socket commands!
      // Settled means the compositor has the last move too: the bridge sends moves from a queue,
      // so the stage reaches its target a moment before that move arrives.
      await waitFor(
        () => {
          const rect = controller.getTelemetry().stageRect;
          const target = controller.getTelemetry().targetRect;
          return (
            rect !== null &&
            target !== null &&
            rect.x === target.x &&
            rect.y === target.y &&
            companionClient.at[0] === rect.x &&
            companionClient.at[1] === rect.y
          );
        },
        4000,
        "Hyprland spring settle",
      );
      const cmdCountWhileIdle = receivedCommands.length;
      await new Promise((r) => setTimeout(r, 180));
      expect(receivedCommands.length).toBe(cmdCountWhileIdle);

      // 3. Push movewindowv2 event -> Astra follows smoothly!
      activeClient = { ...activeClient, at: [620, 600] };
      pushSocket2("movewindowv2>>55a10002,1,1");
      await waitFor(
        () => Math.abs(companionClient.at[1] - (600 - 430 + 32)) <= 2,
        4000,
        "Hyprland movewindowv2 carry",
      );

      // 4. Push activewindowv2 for KeePassXC & Chase Online -> redacted to PRIVATE_WINDOW_TITLE, zero canary leak!
      const canary = "canary-hypr-vault-secret-99.kdbx";
      activeClient = {
        address: "0x55a10003",
        mapped: true,
        hidden: false,
        at: [400, 420],
        size: [900, 600],
        class: "org.keepassxc.KeePassXC",
        title: `${canary} - KeePassXC`,
        pid: 7003,
        fullscreen: 0,
        floating: false,
        monitor: 0,
        focusHistoryID: 0,
      };
      pushSocket2("activewindowv2>>55a10003");
      await waitFor(
        () => controller.getStatus().pauseReason === "private-window",
        4000,
        "Hyprland private-window pause",
      );
      expect(JSON.stringify(recordedEvents)).not.toContain(canary);
      expect(JSON.stringify(controller.getCachedLayout())).not.toContain(canary);
      expect(recordedEvents.at(-1)?.active?.title).toBe(PRIVATE_WINDOW_TITLE);
      expect(recordedEvents.at(-1)?.active?.privateInKwin).toBe(true);

      // 5. Switch back to non-private editor, then push fullscreen>>1 -> pauses with fullscreen-window!
      activeClient = {
        address: "0x55a10002",
        mapped: true,
        hidden: false,
        at: [320, 540],
        size: [1200, 700],
        class: "code",
        title: "notes.ts — Visual Studio Code",
        pid: 7002,
        fullscreen: 1,
        floating: false,
        monitor: 0,
        focusHistoryID: 0,
      };
      pushSocket2("fullscreen>>1");
      await waitFor(
        () => controller.getStatus().pauseReason === "fullscreen-window",
        4000,
        "Hyprland fullscreen pause",
      );

      // Exit fullscreen + add secondary monitor -> resumes perching & queries j/monitors
      activeClient = { ...activeClient, fullscreen: 0 };
      monitorsPayload = [
        ...monitorsPayload,
        { id: 1, name: "HDMI-A-1", x: 2560, y: 0, width: 1920, height: 1080, scale: 1, reserved: [0, 0, 0, 0], transform: 0 },
      ];
      const monitorsBefore = receivedCommands.filter((c) => c === "j/monitors").length;
      pushSocket2("fullscreen>>0");
      pushSocket2("monitoradded>>HDMI-A-1");
      await waitFor(
        () =>
          controller.getStatus().state === "perched" &&
          receivedCommands.filter((c) => c === "j/monitors").length > monitorsBefore,
        4000,
        "Hyprland monitoradded refresh",
      );

      // 6. Drop .socket2.sock client -> bridge reconnects automatically with bounded backoff!
      for (const client of eventClients) client.destroy();
      await waitFor(() => eventClients.size === 1, 2000, "Hyprland socket2 reconnect");

      // 7. Cursor dodge engages input-only click-through via LinuxInputRegionController (empty wl_region [], zero setShape!)
      const targetRect = controller.getTelemetry().targetRect;
      expect(targetRect).not.toBeNull();
      cursorPayload = { x: (targetRect?.x ?? 900) + 140, y: 540 + 10 };
      pushSocket2("movewindowv2>>55a10002,1,1");
      await waitFor(
        () => controller.getStatus().state === "dodging",
        4000,
        "Hyprland cursor dodge",
      );
      expect(inputRegion.diagnostics().usesVisualSetShape).toBe(false);
      expect(waylandInputRegions.some((r) => Array.isArray(r) && r.length === 0)).toBe(true);

      // 8. Disable perching -> restores companion window to saved corner & cleans up socket!
      controller.syncGate({ enabled: false });
      await waitFor(
        () => controller.getStatus().state === "off" && eventClients.size === 0,
        4000,
        "Hyprland clean teardown",
      );
      expect(companionClient.at[0]).toBe(2240);
      expect(companionClient.at[1]).toBe(980);
    } finally {
      await controller.dispose();
      inputRegion.dispose();
    }
  });

  withUnixSocket("bounds Hyprland .socket2.sock reconnect attempts cleanly when the compositor stays down", async () => {
    const dir = await makeTempDir("astra-hypr-backoff-");
    const cmdSock = join(dir, ".socket.sock");
    const evtSock = join(dir, ".socket2.sock");
    const evtSockets = new Set<Socket>();

    const cmdServer = createServer((socket) => {
      socket.on("data", () => socket.end("{}"));
    });
    const evtServer = createServer((socket) => {
      evtSockets.add(socket);
      socket.on("close", () => evtSockets.delete(socket));
    });
    await listenUnixServer(cmdServer, cmdSock);
    await listenUnixServer(evtServer, evtSock);

    const bridge = new HyprlandIpcPerchBridge({
      appId: "astra-navi-desktop",
      title: "Astra Navi",
      commandSocketPath: cmdSock,
      eventSocketPath: evtSock,
      reconnectInitialMs: 15,
      reconnectMaxMs: 30,
      maxReconnectAttempts: 2,
      onEvent: () => undefined,
    });

    try {
      expect(await bridge.start()).toBe(true);
      expect(bridge.running).toBe(true);
      // Drop existing sockets first so server.close() completes immediately, then shut down server
      for (const s of evtSockets) s.destroy();
      await closeServer(evtServer);
      await waitFor(() => !bridge.running, 2000, "bounded reconnect stop");
      expect(bridge.reconnectCount).toBe(2);
    } finally {
      await bridge.stop(null);
    }
  });
});

// ============================================================================
// 4. Live Unix-Domain Socket Mock Tests — Sway/wlroots Binary i3-ipc & wlr-layer-shell
// ============================================================================

describe("P5-3a Sway/wlroots binary i3-ipc & wlr-layer-shell live Unix-socket tests", () => {
  it("encodes/decodes binary i3-ipc framing across partial chunks and validates con_id / coordinates", () => {
    const f1 = encodeI3IpcMessage(I3_IPC_MSG_TYPE.GET_TREE, "");
    const f2 = encodeI3IpcMessage(I3_IPC_EVENT_TYPE.WINDOW, JSON.stringify({ change: "focus" }));
    expect(f1.subarray(0, 6).toString("ascii")).toBe(I3_IPC_MAGIC);
    expect(f1.length).toBe(I3_IPC_HEADER_BYTES);
    expect(f1.readUInt32LE(6)).toBe(0);
    expect(f1.readUInt32LE(10)).toBe(I3_IPC_MSG_TYPE.GET_TREE);

    // Split f1+f2 mid-header and mid-payload to verify streaming frame assembly
    const combined = Buffer.concat([f1, f2]);
    const partA = combined.subarray(0, 10);
    const partB = combined.subarray(10, 22);
    const partC = combined.subarray(22);

    const d1 = decodeI3IpcFrames(partA);
    expect(d1.frames).toEqual([]);
    const d2 = decodeI3IpcFrames(Buffer.concat([d1.remainder, partB]));
    expect(d2.frames).toHaveLength(1);
    expect(d2.frames[0]?.type).toBe(I3_IPC_MSG_TYPE.GET_TREE);
    const d3 = decodeI3IpcFrames(Buffer.concat([d2.remainder, partC]));
    expect(d3.frames).toHaveLength(1);
    expect(d3.frames[0]?.type).toBe(I3_IPC_EVENT_TYPE.WINDOW);
    expect(JSON.parse(d3.frames[0]?.payload ?? "{}")).toEqual({ change: "focus" });
    expect(d3.remainder.length).toBe(0);

    // Invalid magic throws cleanly
    expect(() => decodeI3IpcFrames(Buffer.from("badmag00000000", "ascii"))).toThrow(/Invalid i3-ipc/);

    // Strict con_id & bounds validation (zero injection!)
    expect(normalizeSwayConId(101)).toBe(101);
    expect(normalizeSwayConId("202")).toBe(202);
    expect(buildSwayMoveCommand(101, 512.4, 199.6)).toBe("[con_id=101] move position 512 200");
    expect(buildSwayLayerCommand(101, true)).toBe("[con_id=101] floating enable, sticky enable");
    expect(buildSwayLayerCommand(101, false)).toBe("[con_id=101] floating enable, sticky disable");

    for (const badId of [0, -1, Number.NaN, "101]; exec sh -c evil", "101; exec id", "abc", ""]) {
      expect(buildSwayMoveCommand(badId, 100, 100)).toBeNull();
    }
    expect(buildSwayMoveCommand(101, Number.NaN, 50)).toBeNull();
    expect(buildSwayMoveCommand(101, 50_000, 50)).toBeNull();

    const outputs = parseSwayOutputs(
      JSON.stringify([
        { name: "DP-1", active: true, rect: { x: 0, y: 0, width: 2560, height: 1440 }, scale: 1.5 },
        { name: "DP-2", active: false, rect: { x: 2560, y: 0, width: 1920, height: 1080 }, scale: 1 },
      ]),
    );
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ id: "DP-1", scaleFactor: 1.5, primary: true });
  });

  it("builds input-only wlr-layer-shell descriptors for bottom-center subtitles and fullscreen click-through coach", () => {
    const subtitles = buildWlrLayerShellDescriptor("subtitles-bottom-center", { bottomMarginPx: 56 });
    expect(subtitles).toEqual({
      protocol: "zwlr_layer_shell_v1",
      role: "subtitles-bottom-center",
      namespace: "astra-navi-subtitles",
      layer: "overlay",
      anchor: ["bottom"],
      exclusiveZone: 0,
      margin: { top: 0, right: 0, bottom: 56, left: 0 },
      keyboardInteractivity: "none",
      clickThrough: true,
      inputRegion: [],
      usesVisualSetShape: false,
    });

    const coach = buildWlrLayerShellDescriptor("coach-fullscreen-clickthrough");
    expect(coach).toEqual({
      protocol: "zwlr_layer_shell_v1",
      role: "coach-fullscreen-clickthrough",
      namespace: "astra-navi-coach-overlay",
      layer: "overlay",
      anchor: ["top", "bottom", "left", "right"],
      exclusiveZone: -1,
      margin: { top: 0, right: 0, bottom: 0, left: 0 },
      keyboardInteractivity: "none",
      clickThrough: true,
      inputRegion: [],
      usesVisualSetShape: false,
    });

    const companion = buildWlrLayerShellDescriptor("companion-perch", {
      x: 420,
      y: 140,
      clickThrough: false,
      inputRegion: [{ x: 10, y: 20, width: 260, height: 400 }],
    });
    expect(companion.layer).toBe("top");
    expect(companion.anchor).toEqual(["top", "left"]);
    expect(companion.margin).toEqual({ top: 140, right: 0, bottom: 0, left: 420 });
    expect(companion.usesVisualSetShape).toBe(false);
  });

  withUnixSocket("speaks binary i3-ipc over $SWAYSOCK for GET_TREE, GET_OUTPUTS, SUBSCRIBE window events, RUN_COMMAND moves, layer sticky toggle, and privacy redaction", async () => {
    const dir = await makeTempDir("astra-sway-");
    const swaySock = join(dir, "sway-ipc.sock");

    const runCommands: string[] = [];
    const subscriptions: string[][] = [];
    const subscriberSockets = new Set<Socket>();

    const companionNode = {
      id: 101,
      type: "floating_con",
      name: "Astra Navi",
      app_id: "astra-navi-desktop",
      pid: 8001,
      focused: false,
      visible: true,
      fullscreen_mode: 0,
      rect: { x: 2200, y: 950, width: 280, height: 430 },
      nodes: [],
      floating_nodes: [],
    };
    let focusedWindowNode: Record<string, unknown> = {
      id: 202,
      type: "con",
      name: "README.md — Foot",
      app_id: "foot",
      pid: 8002,
      focused: true,
      visible: true,
      fullscreen_mode: 0,
      rect: { x: 300, y: 520, width: 1300, height: 740 },
      nodes: [],
      floating_nodes: [],
    };

    const buildTree = (): Record<string, unknown> => ({
      id: 1,
      type: "root",
      name: "root",
      nodes: [
        {
          id: 2,
          type: "output",
          name: "DP-1",
          rect: { x: 0, y: 0, width: 2560, height: 1440 },
          nodes: [
            {
              id: 3,
              type: "workspace",
              name: "1",
              nodes: [focusedWindowNode],
              floating_nodes: [companionNode],
            },
          ],
          floating_nodes: [],
        },
      ],
      floating_nodes: [],
    });

    const swayServer = createServer((socket) => {
      let incoming: Buffer = Buffer.alloc(0);
      socket.on("data", (chunk: Buffer) => {
        incoming = incoming.length > 0 ? Buffer.concat([incoming, chunk]) : chunk;
        const decoded = decodeI3IpcFrames(incoming);
        incoming = decoded.remainder;
        for (const frame of decoded.frames) {
          if (frame.type === I3_IPC_MSG_TYPE.SUBSCRIBE) {
            subscriptions.push(JSON.parse(frame.payload) as string[]);
            subscriberSockets.add(socket);
            socket.on("close", () => subscriberSockets.delete(socket));
            socket.write(encodeI3IpcMessage(I3_IPC_MSG_TYPE.SUBSCRIBE, JSON.stringify({ success: true })));
          } else if (frame.type === I3_IPC_MSG_TYPE.GET_OUTPUTS) {
            socket.write(
              encodeI3IpcMessage(
                I3_IPC_MSG_TYPE.GET_OUTPUTS,
                JSON.stringify([{ name: "DP-1", active: true, rect: { x: 0, y: 0, width: 2560, height: 1440 }, scale: 1 }]),
              ),
            );
          } else if (frame.type === I3_IPC_MSG_TYPE.GET_TREE) {
            socket.write(encodeI3IpcMessage(I3_IPC_MSG_TYPE.GET_TREE, JSON.stringify(buildTree())));
          } else if (frame.type === I3_IPC_MSG_TYPE.RUN_COMMAND) {
            runCommands.push(frame.payload);
            const m = /^\[con_id=(\d+)\] move position (-?\d+) (-?\d+)$/.exec(frame.payload);
            if (m?.[1] === "101" && m[2] && m[3]) {
              companionNode.rect.x = Number(m[2]);
              companionNode.rect.y = Number(m[3]);
            }
            socket.write(encodeI3IpcMessage(I3_IPC_MSG_TYPE.RUN_COMMAND, JSON.stringify([{ success: true }])));
          }
        }
      });
    });

    await listenUnixServer(swayServer, swaySock);

    const pushSwayEvent = (eventType: number, payload: unknown): void => {
      const frame = encodeI3IpcMessage(eventType, JSON.stringify(payload));
      for (const s of subscriberSockets) s.write(frame);
    };

    const recordedEvents: WaylandCompositorEvent[] = [];
    let createdBridge: SwayWlrootsPerchBridge | null = null;

    const controller = new WindowPerchController({
      backend: "sway-wlroots",
      wayland: {
        appId: "astra-navi-desktop",
        title: "Astra Navi",
        swaySocketPath: swaySock,
        createBridge: (_kind, onEvent) => {
          createdBridge = new SwayWlrootsPerchBridge({
            appId: "astra-navi-desktop",
            title: "Astra Navi",
            ownPid: 8001,
            socketPath: swaySock,
            onEvent: (ev) => {
              recordedEvents.push(ev);
              onEvent(ev);
            },
          });
          return createdBridge;
        },
      },
      getLayout: async () => null,
      getDisplays: () => [],
      getCursorPoint: () => null,
      getStageBounds: () => ({ x: 0, y: 0, width: 280, height: 430 }),
      setStageBounds: () => undefined,
      ownPid: 8001,
    });

    try {
      controller.syncGate({
        enabled: true,
        windowVisible: true,
        windowMode: "floating",
        handsOff: false,
        gameActive: false,
        screenLocked: false,
      });

      await waitFor(
        () =>
          controller.getStatus().state === "perched" &&
          Math.abs(companionNode.rect.y - (520 - 430 + 32)) <= 2,
        4000,
        "initial Sway binary i3-ipc perch",
      );
      expect(controller.getCompositorBackend()).toBe("sway-wlroots");
      expect(controller.getStatus().detail).toContain("Sway/wlroots IPC");
      expect(subscriptions).toContainEqual(["window", "workspace", "output"]);
      expect(runCommands.some((c) => c.startsWith("[con_id=101] move position "))).toBe(true);

      // Verify setCompanionLayer & overlay descriptors on Sway bridge
      if (!createdBridge) throw new Error("Expected SwayWlrootsPerchBridge to be instantiated");
      const swayBridge: SwayWlrootsPerchBridge = createdBridge;
      const layered = await swayBridge.setCompanionLayer(true);
      expect(layered).toBe(true);
      expect(runCommands).toContain("[con_id=101] floating enable, sticky enable");
      expect(swayBridge.getOverlayDescriptor("subtitles-bottom-center").anchor).toEqual(["bottom"]);
      expect(swayBridge.getOverlayDescriptor("coach-fullscreen-clickthrough").clickThrough).toBe(true);

      // Push live binary EVENT_WINDOW move -> Astra glides to updated y!
      focusedWindowNode = {
        ...focusedWindowNode,
        rect: { x: 450, y: 610, width: 1300, height: 700 },
      };
      pushSwayEvent(I3_IPC_EVENT_TYPE.WINDOW, { change: "move", container: focusedWindowNode });
      await waitFor(
        () => Math.abs(companionNode.rect.y - (610 - 430 + 32)) <= 2,
        4000,
        "Sway window move carry",
      );

      // Push live binary EVENT_WINDOW focus on private banking window -> redacted before leaving bridge!
      const bankCanary = "canary-sway-acct-4411";
      const privateBankNode = {
        id: 203,
        type: "con",
        name: `Accounts | Chase Online — ${bankCanary} — Firefox`,
        app_id: "firefox",
        pid: 8003,
        focused: true,
        visible: true,
        fullscreen_mode: 0,
        rect: { x: 300, y: 500, width: 1200, height: 700 },
      };
      pushSwayEvent(I3_IPC_EVENT_TYPE.WINDOW, { change: "focus", container: privateBankNode });
      await waitFor(
        () => controller.getStatus().pauseReason === "private-window",
        4000,
        "Sway private banking window pause",
      );
      expect(JSON.stringify(recordedEvents)).not.toContain(bankCanary);
      expect(recordedEvents.at(-1)?.active?.title).toBe(PRIVATE_WINDOW_TITLE);
      expect(recordedEvents.at(-1)?.active?.privateInKwin).toBe(true);

      // Disable perching -> sends restore move to saved corner (2200, 950) and disconnects cleanly
      controller.syncGate({ enabled: false });
      await waitFor(
        () => controller.getStatus().state === "off" && subscriberSockets.size === 0,
        4000,
        "Sway clean stop & restore",
      );
      expect(companionNode.rect.x).toBe(2200);
      expect(companionNode.rect.y).toBe(950);
    } finally {
      await controller.dispose();
    }
  });
});

// ============================================================================
// 5. GNOME 48–50 Shell Extension — Live Private D-Bus Contract & Static/VM Audit
// ============================================================================

describe("P5-3a GNOME 48–50 Shell Extension static audit, VM behavioral audit & live D-Bus contract", () => {
  it("passes node --check ESM syntax check, metadata.json validation, static security audit, and sandboxed VM privacy/teardown tests", () => {
    const metadataRaw = readFileSync(join(GNOME_EXT_DIR, "metadata.json"), "utf8");
    const metadata = JSON.parse(metadataRaw) as {
      uuid: string;
      "shell-version": string[];
      name: string;
    };
    expect(metadata.uuid).toBe("astra-navi-window-bridge@astranavi.app");
    expect(metadata["shell-version"]).toEqual(["47", "48", "49", "50"]);

    const extPath = join(GNOME_EXT_DIR, "extension.js");
    const extSrc = readFileSync(extPath, "utf8");
    const readmeSrc = readFileSync(join(GNOME_EXT_DIR, "README.md"), "utf8");
    expect(readmeSrc).toContain("astra-navi-window-bridge@astranavi.app");
    expect(readmeSrc).toContain("portal-only");

    // 1. Valid ESM syntax verified by Node itself (`node --check`)
    expect(() => execFileSync(process.execPath, ["--check", extPath], { stdio: "pipe" })).not.toThrow();

    // 2. Static security & minimal-surface audit
    const extCodeOnly = extSrc
      .split("\n")
      .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
      .join("\n");
    expect(extCodeOnly).toContain('BUS_NAME = "app.astranavi.WindowBridge"');
    expect(extCodeOnly).toContain('OBJECT_PATH = "/app/astranavi/WindowBridge"');
    expect(extCodeOnly).toContain("Gio.BusType.SESSION");
    expect(extCodeOnly).toContain("GetActiveWindow()");
    expect(extCodeOnly).toContain("MoveCompanionWindow(x, y)");
    expect(extCodeOnly).toContain("SetCompanionLayer(keepAbove, skipTaskbar)");
    expect(extCodeOnly).toContain("unexport()");
    expect(extCodeOnly).toContain("Gio.bus_unown_name(");
    expect(extCodeOnly).not.toMatch(/Gio\.Subprocess|GLib\.spawn|Soup|Gio\.File|console\.log|global\.log|\beval\s*\(|setShape\s*\(/);

    // 3. Execute extension.js logic inside a sandboxed VM with mock GJS globals to test in-extension
    //    privacy redaction, companion-only moves, zero focus theft, and full disable() cleanup!
    const stripped = extSrc
      .replace(/^import .*$/gm, "")
      .replace(/export default class /, "class ") + "\nAstraNaviWindowBridgeExtension;";

    const unexportedCalls: number[] = [];
    const unownedIds: number[] = [];
    let exportedService: {
      GetActiveWindow(): string;
      MoveCompanionWindow(x: number, y: number): boolean;
      SetCompanionLayer(keepAbove: boolean, skipTaskbar: boolean): boolean;
    } | null = null;

    const makeMockMetaWindow = (opts: {
      id: number;
      cls: string;
      title: string;
      pid: number;
      rect: { x: number; y: number; width: number; height: number };
      type?: number;
    }) => {
      const state = {
        rect: { ...opts.rect },
        above: false,
        sticky: false,
        skipTaskbar: false,
        activated: false,
        moveCalls: [] as Array<{ userOp: boolean; x: number; y: number }>,
      };
      return {
        state,
        minimized: false,
        maximized_horizontally: false,
        maximized_vertically: false,
        get_id: () => opts.id,
        get_wm_class: () => opts.cls,
        get_wm_class_instance: () => opts.cls,
        get_title: () => opts.title,
        get_pid: () => opts.pid,
        get_window_type: () => opts.type ?? 0,
        get_frame_rect: () => ({ ...state.rect }),
        get_monitor: () => 0,
        is_fullscreen: () => false,
        move_frame: (userOp: boolean, x: number, y: number) => {
          state.moveCalls.push({ userOp, x, y });
          state.rect.x = x;
          state.rect.y = y;
        },
        make_above: () => {
          state.above = true;
        },
        unmake_above: () => {
          state.above = false;
        },
        stick: () => {
          state.sticky = true;
        },
        unstick: () => {
          state.sticky = false;
        },
        set_skip_taskbar: (v: boolean) => {
          state.skipTaskbar = v;
        },
        activate: () => {
          state.activated = true;
        },
      };
    };

    const companionWin = makeMockMetaWindow({
      id: 1,
      cls: "astra-navi-desktop",
      title: "Astra Navi",
      pid: 9001,
      rect: { x: 1600, y: 600, width: 280, height: 430 },
    });
    const secretVaultWin = makeMockMetaWindow({
      id: 2,
      cls: "org.keepassxc.KeePassXC",
      title: "canary-gnome-vault-88.kdbx - KeePassXC",
      pid: 9002,
      rect: { x: 200, y: 300, width: 1000, height: 600 },
    });
    const encodedIncognitoWin = makeMockMetaWindow({
      id: 3,
      cls: "firefox",
      title: "canary-gnome-incog %2570rivate browsing — Firefox",
      pid: 9003,
      rect: { x: 220, y: 320, width: 1100, height: 640 },
    });
    const editorWin = makeMockMetaWindow({
      id: 4,
      cls: "code",
      title: "main.ts — Visual Studio Code",
      pid: 9004,
      rect: { x: 250, y: 400, width: 1200, height: 650 },
    });

    let focusedWin = secretVaultWin;
    let grabOp = 0;

    const sandbox = createContext({
      Gio: {
        BusType: { SESSION: 2 },
        BusNameOwnerFlags: { NONE: 0 },
        DBus: { session: {} },
        DBusExportedObject: {
          wrapJSObject: (_xml: string, svc: typeof exportedService) => {
            exportedService = svc;
            return {
              export: () => undefined,
              unexport: () => unexportedCalls.push(1),
            };
          },
        },
        bus_own_name: () => 42,
        bus_unown_name: (id: number) => unownedIds.push(id),
      },
      Meta: {
        WindowType: { NORMAL: 0, DIALOG: 3 },
        GrabOp: { NONE: 0, MOVING: 1 },
      },
      Extension: class BaseExtension {
        readonly uuid = "astra-navi-window-bridge@astranavi.app";
      },
      global: {
        get_window_actors: () =>
          [companionWin, secretVaultWin, encodedIncognitoWin, editorWin].map((w) => ({
            meta_window: w,
          })),
        get_pointer: () => [500, 600, 0],
        display: {
          get_focus_window: () => focusedWin,
          get_grab_op: () => grabOp,
          get_n_monitors: () => 1,
          get_primary_monitor: () => 0,
          get_monitor_geometry: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
          get_monitor_scale: () => 1,
        },
        workspace_manager: {
          get_active_workspace: () => ({
            get_work_area_for_monitor: () => ({ x: 0, y: 32, width: 1920, height: 1048 }),
          }),
        },
      },
    });

    const ExtCtor = runInContext(stripped, sandbox) as new () => { enable(): void; disable(): void };
    const ext = new ExtCtor();
    ext.enable();
    if (!exportedService) throw new Error("Expected GNOME extension to export D-Bus service");
    const svc: {
      GetActiveWindow(): string;
      MoveCompanionWindow(x: number, y: number): boolean;
      SetCompanionLayer(keepAbove: boolean, skipTaskbar: boolean): boolean;
    } = exportedService;

    // Private password manager title is scrubbed BEFORE D-Bus serialization!
    const vaultRaw = svc.GetActiveWindow();
    expect(vaultRaw).not.toContain("canary-gnome-vault-88");
    const vaultJson = JSON.parse(vaultRaw) as { active: { title: string; privateInCompositor: boolean } };
    expect(vaultJson.active.title).toBe(PRIVATE_WINDOW_TITLE);
    expect(vaultJson.active.privateInCompositor).toBe(true);

    // Percent-encoded incognito title is also scrubbed BEFORE D-Bus serialization!
    focusedWin = encodedIncognitoWin;
    const incogRaw = svc.GetActiveWindow();
    expect(incogRaw).not.toContain("canary-gnome-incog");
    expect(JSON.parse(incogRaw).active.title).toBe(PRIVATE_WINDOW_TITLE);

    // Ordinary editor window passes through cleanly
    focusedWin = editorWin;
    const editorJson = JSON.parse(svc.GetActiveWindow()) as {
      active: { title: string; privateInCompositor: boolean };
    };
    expect(editorJson.active.title).toBe("main.ts — Visual Studio Code");
    expect(editorJson.active.privateInCompositor).toBe(false);

    // MoveCompanionWindow moves ONLY Astra's companion window (never user windows, zero focus theft!)
    expect(svc.MoveCompanionWindow(740, 120)).toBe(true);
    expect(companionWin.state.moveCalls).toEqual([{ userOp: false, x: 740, y: 120 }]);
    expect(companionWin.state.activated).toBe(false);
    expect(editorWin.state.moveCalls).toEqual([]);

    // Rejects invalid/out-of-bounds coordinates and skips during user drag grab
    expect(svc.MoveCompanionWindow(Number.NaN, 100)).toBe(false);
    expect(svc.MoveCompanionWindow(99_999, 100)).toBe(false);
    grabOp = 1;
    expect(svc.MoveCompanionWindow(800, 140)).toBe(false);
    grabOp = 0;

    // SetCompanionLayer toggles above/sticky on companion only, and disable() tears down cleanly!
    expect(svc.SetCompanionLayer(true, true)).toBe(true);
    expect(companionWin.state.above).toBe(true);
    expect(companionWin.state.sticky).toBe(true);
    expect(companionWin.state.skipTaskbar).toBe(true);

    ext.disable();
    expect(companionWin.state.above).toBe(false);
    expect(companionWin.state.sticky).toBe(false);
    expect(unexportedCalls).toEqual([1]);
    expect(unownedIds).toEqual([42]);
  });

  describe.runIf(shouldRunPrivateBus())("live private session D-Bus GNOME bridge contract", () => {
    let privateBus: PrivateBus | null = null;

    beforeAll(async () => {
      privateBus = await startPrivateBus();
    });

    afterAll(async () => {
      await privateBus?.stop();
    });

    it("gracefully degrades to portal-only when app.astranavi.WindowBridge is not installed (zero crash/spam)", async () => {
      if (!privateBus) throw new Error("privateBus unavailable");
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

      const env: NodeJS.ProcessEnv = {
        DBUS_SESSION_BUS_ADDRESS: privateBus.address,
        XDG_CURRENT_DESKTOP: "GNOME",
        XDG_SESSION_TYPE: "wayland",
      };

      const controller = new WindowPerchController({
        backend: "gnome-extension",
        wayland: {
          appId: "astra-navi-desktop",
          title: "Astra Navi",
          env,
          gnomePollIntervalMs: 0,
        },
        getLayout: async () => null,
        getDisplays: () => [],
        getCursorPoint: () => null,
        getStageBounds: () => ({ x: 0, y: 0, width: 280, height: 430 }),
        setStageBounds: () => undefined,
      });

      try {
        controller.syncGate({
          enabled: true,
          windowVisible: true,
          windowMode: "floating",
          handsOff: false,
          gameActive: false,
          screenLocked: false,
        });

        await waitFor(
          () => controller.getStatus().state === "unsupported",
          3000,
          "GNOME missing-extension portal-only degradation",
        );
        expect(controller.getDegradationMode()).toBe("portal-only");
        expect(controller.getStatus().detail).toContain("portal-only");
        expect(warnSpy).not.toHaveBeenCalled();
        expect(errSpy).not.toHaveBeenCalled();
      } finally {
        await controller.dispose();
        warnSpy.mockRestore();
        errSpy.mockRestore();
      }
    });

    it("connects over persistent openSessionBus() to app.astranavi.WindowBridge, enforces defense-in-depth bridge redaction, moves companion, and restores on stop", async () => {
      if (!privateBus) throw new Error("privateBus unavailable");
      const env: NodeJS.ProcessEnv = {
        DBUS_SESSION_BUS_ADDRESS: privateBus.address,
        XDG_CURRENT_DESKTOP: "GNOME",
        XDG_SESSION_TYPE: "wayland",
      };

      // Stand up mock GNOME extension service on the private session bus
      const mockExtBus = await SessionBus.open(privateBus.address);
      const movedCoords: Array<{ x: number; y: number }> = [];
      const layerCalls: Array<{ keepAbove: boolean; skipTaskbar: boolean }> = [];
      const companionRect = { x: 1620, y: 610, width: 280, height: 430 };
      let mockActive: Record<string, unknown> = {
        id: "gnome-win-1",
        app: "org.gnome.TextEditor",
        title: "draft.md — Text Editor",
        privateInCompositor: false,
        pid: 4500,
        fullScreen: false,
        minimized: false,
        maximized: false,
        dialog: false,
        normalWindow: true,
        displayId: "monitor-0",
        rect: { x: 240, y: 500, width: 1100, height: 540 },
      };

      await mockExtBus.call(DBUS_SERVICE, DBUS_PATH, DBUS_INTERFACE, "RequestName", "su", [
        GNOME_WINDOW_BRIDGE_SERVICE,
        0,
      ]);
      mockExtBus.serve(GNOME_WINDOW_BRIDGE_PATH, (call) => {
        if (call.interface !== GNOME_WINDOW_BRIDGE_INTERFACE) return undefined;
        if (call.member === "GetActiveWindow") {
          return {
            signature: "s",
            body: [
              JSON.stringify({
                active: mockActive,
                companionRect,
                cursor: { x: 40, y: 1000 },
                displays: [
                  {
                    id: "monitor-0",
                    workArea: { x: 0, y: 32, width: 1920, height: 1048 },
                    bounds: { x: 0, y: 0, width: 1920, height: 1080 },
                    scaleFactor: 1,
                    primary: true,
                  },
                ],
                desktopSize: { width: 1920, height: 1080 },
                userDragging: false,
              }),
            ],
          };
        }
        if (call.member === "MoveCompanionWindow" && call.signature === "ii") {
          const x = Number(call.body[0]);
          const y = Number(call.body[1]);
          movedCoords.push({ x, y });
          companionRect.x = x;
          companionRect.y = y;
          return { signature: "b", body: [true] };
        }
        if (call.member === "SetCompanionLayer" && call.signature === "bb") {
          layerCalls.push({
            keepAbove: Boolean(call.body[0]),
            skipTaskbar: Boolean(call.body[1]),
          });
          return { signature: "b", body: [true] };
        }
        return undefined;
      });

      const recordedEvents: WaylandCompositorEvent[] = [];
      let gnomeBridge: GnomeExtensionPerchBridge | null = null;

      const controller = new WindowPerchController({
        backend: "gnome-extension",
        wayland: {
          appId: "astra-navi-desktop",
          title: "Astra Navi",
          env,
          gnomePollIntervalMs: 0,
          createBridge: (_kind, onEvent) => {
            gnomeBridge = new GnomeExtensionPerchBridge({
              appId: "astra-navi-desktop",
              title: "Astra Navi",
              env,
              pollIntervalMs: 0,
              onEvent: (ev) => {
                recordedEvents.push(ev);
                onEvent(ev);
              },
            });
            return gnomeBridge;
          },
        },
        getLayout: async () => null,
        getDisplays: () => [],
        getCursorPoint: () => null,
        getStageBounds: () => ({ x: 0, y: 0, width: 280, height: 430 }),
        setStageBounds: () => undefined,
      });

      try {
        controller.syncGate({
          enabled: true,
          windowVisible: true,
          windowMode: "floating",
          handsOff: false,
          gameActive: false,
          screenLocked: false,
        });

        await waitFor(
          () =>
            controller.getStatus().state === "perched" &&
            Math.abs(companionRect.y - (500 - 430 + 32)) <= 2,
          4000,
          "GNOME extension initial perch",
        );
        expect(controller.getCompositorBackend()).toBe("gnome-extension");
        expect(controller.getDegradationMode()).toBe("native-compositor");
        expect(controller.getStatus().detail).toContain("GNOME Shell Extension");
        expect(layerCalls).toEqual([{ keepAbove: true, skipTaskbar: true }]);
        expect(movedCoords.length).toBeGreaterThanOrEqual(1);

        // Defense-in-depth: even if a misbehaving/older extension sends an unredacted banking title,
        // the bridge side MUST redact it before emitting to WindowPerchController!
        const bridgeCanary = "canary-bridge-defense-5555";
        mockActive = {
          ...mockActive,
          id: "gnome-win-bank",
          app: "firefox",
          title: `Accounts | Bank of America — ${bridgeCanary} — Firefox`,
          privateInCompositor: false,
        };
        if (!gnomeBridge) throw new Error("Expected GnomeExtensionPerchBridge to be instantiated");
        const activeGnomeBridge: GnomeExtensionPerchBridge = gnomeBridge;
        activeGnomeBridge.sendPoll();
        await waitFor(
          () => controller.getStatus().pauseReason === "private-window",
          3000,
          "GNOME bridge-side defense-in-depth redaction",
        );
        expect(JSON.stringify(recordedEvents)).not.toContain(bridgeCanary);
        expect(recordedEvents.at(-1)?.active?.title).toBe(PRIVATE_WINDOW_TITLE);

        // Disable perching -> restores saved corner (1620, 610) via MoveCompanionWindow
        controller.syncGate({ enabled: false });
        await waitFor(
          () => controller.getStatus().state === "off" && companionRect.x === 1620 && companionRect.y === 610,
          3000,
          "GNOME clean restore on disable",
        );
      } finally {
        await controller.dispose();
        mockExtBus.close();
      }
    });
  });
});

// ============================================================================
// 6. Input-Only Click-Through Invariant & Static Hygiene
// ============================================================================

describe("P5-3a Input-Only Click-Through & Zero-Shell Static Invariants", () => {
  it("composes LinuxInputRegionController with usesVisualSetShape: false and never invokes BrowserWindow.setShape() or shell commands", () => {
    const applied: Array<readonly InputRect[] | null> = [];
    const coordinator = new WaylandInputClickThroughCoordinator({
      env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-1" },
      platform: "linux",
      waylandBridge: {
        setSurfaceInputRegion: (rects) => {
          applied.push(rects);
          return true;
        },
      },
    });

    expect(coordinator.usesVisualSetShape).toBe(false);
    expect(coordinator.diagnostics().usesVisualSetShape).toBe(false);

    const rects = coordinator.updateSilhouette({
      windowBounds: { width: 440, height: 820 },
      avatarRects: [{ x: 160, y: 390, width: 280, height: 430 }],
      speechBalloonRect: { x: 20, y: 120, width: 320, height: 180 },
    });
    expect(rects.length).toBeGreaterThanOrEqual(1);
    coordinator.setDodgePassThrough(true);
    expect(applied.at(-1)).toEqual([]);
    coordinator.setDodgePassThrough(false);
    expect(applied.at(-1)).toBeNull();
    coordinator.dispose();

    // Static check: zero BrowserWindow.setShape() and zero shell/CLI spawning in new/modified modules
    const bridgeDir = join(ROOT, "src/main/waylandCompositorBridge");
    const bridgeSubmodules = existsSync(bridgeDir)
      ? readdirSync(bridgeDir)
          .filter((name) => name.endsWith(".ts"))
          .map((name) => `src/main/waylandCompositorBridge/${name}`)
      : [];
    for (const relPath of [
      "src/main/waylandCompositorBridge.ts",
      ...bridgeSubmodules,
      "src/main/windowPerching.ts",
    ]) {
      const code = readFileSync(join(ROOT, relPath), "utf8")
        .split("\n")
        .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
        .join("\n");
      expect(code, `${relPath} must never call setShape()`).not.toMatch(/\.setShape\s*\(/);
      expect(code, `${relPath} must never spawn hyprctl/swaymsg/dbus-send/gdbus/sh`).not.toMatch(
        /\b(?:execFile|execSync|spawn|spawnSync)\s*\(|\b(?:hyprctl|swaymsg)\b/,
      );
    }
  });
});

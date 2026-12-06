import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertFileMode,
  assertLocalOnlyFailClosed,
  assertNoSecretsInOutput,
  assertZeroAiCalls,
  createE2eSandbox,
  createLocalTestHttpServer,
  createLoopbackOpenAiServer,
  probeContractTarget,
  probeTargetModule,
  spawnAstraCli,
  startDaemonClient,
  type E2eSandbox,
} from "../harness.ts";

// ---------- Structural Interfaces for Dynamically Probed Modules ----------

interface DaemonHealthLike {
  ok: boolean;
  pid: number;
  offline: { mode: string; online: boolean; forcedOffline: boolean } | null;
  subsystems: Record<string, { ok: boolean; detail?: string }>;
}

interface AstraDaemonLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  health(): Promise<DaemonHealthLike>;
  registerSubsystem(
    name: string,
    hooks: {
      start?: () => Promise<void> | void;
      stop?: () => Promise<void> | void;
    },
  ): void;
  getOfflineCoordinator(): OfflineCoordinatorLike | null;
}

interface DaemonRuntimeModuleLike extends Record<string, unknown> {
  AstraDaemon: new (options?: Record<string, unknown>) => AstraDaemonLike;
}

interface DaemonIpcServerLike {
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface DaemonIpcModuleLike extends Record<string, unknown> {
  DaemonIpcServer: new (options: Record<string, unknown>) => DaemonIpcServerLike;
}

interface ServiceUnitsModuleLike extends Record<string, unknown> {
  generateServiceUnit(options?: Record<string, unknown>): {
    platform: string;
    unitName: string;
    targetPath: string;
    content: string;
  };
}

interface XdgPortalCapabilitiesLike {
  portalDaemonAvailable: boolean;
  compositor: string;
  screenCast: { available: boolean; reason: string | null };
  globalShortcuts: { available: boolean; reason: string | null };
  remoteDesktop: { available: boolean; reason: string | null; fallbackHint: string | null };
  notices: string[];
}

interface XdgPortalModuleLike extends Record<string, unknown> {
  XdgDesktopPortalAdapter: new (options?: {
    env?: NodeJS.ProcessEnv;
    runner?: (program: string, args: readonly string[], timeoutMs?: number) => Promise<string>;
  }) => {
    probe(force?: boolean): Promise<XdgPortalCapabilitiesLike>;
    createRemoteDesktopSession(): Promise<{ ok: boolean; unsupported?: boolean; reason?: string }>;
    bindGlobalShortcuts(
      shortcuts: readonly { id: string; description: string }[],
    ): Promise<{ ok: boolean; unsupported?: boolean; reason?: string }>;
  };
  parsePipeWireNodeId(output: string): number | null;
}

interface DesktopModuleLike extends Record<string, unknown> {
  actOnWindow(
    scriptDir: string,
    id: string,
    action: "focus" | "minimize" | "maximize" | "close",
    options?: {
      env?: NodeJS.ProcessEnv;
      runner?: (program: string, args: readonly string[]) => Promise<string>;
    },
  ): Promise<boolean>;
}

interface HandsModuleLike extends Record<string, unknown> {
  Hands: new (options: { script: string; adapter?: unknown }) => {
    dispose(): Promise<void>;
  };
}

interface LinuxPlatformModuleLike extends Record<string, unknown> {
  LinuxPlatformAdapter: new (options: Record<string, unknown>) => {
    screenCapture: {
      captureScreen(outPath: string): Promise<void>;
    };
    dispose?(): void;
  };
}

interface MobileRuntimeAdapterLike {
  readonly stationLink: {
    verifyPinnedCert(expected: string, presented: string): boolean;
  };
  readonly outbox: {
    enqueue(item: { text: string }): Promise<{ id: string; text: string }>;
    list(): Promise<{ id: string; text: string }[]>;
    flush(target: {
      baseUrl: string;
      bearerToken: string;
    }): Promise<{ sent: number; remaining: number }>;
  };
  readonly notifications: {
    presentAlert(alert: {
      id: string;
      title: string;
      body: string;
      approvalId?: string;
    }): Promise<void>;
  };
}

interface MobileModuleLike extends Record<string, unknown> {
  isPrivateLanStationUrl(rawUrl: string): boolean;
  createMobileRuntimeAdapter(options: {
    platform: "android" | "ios";
    bridge?: Record<string, unknown>;
  }): MobileRuntimeAdapterLike;
}

interface ProviderAdapterLike {
  readonly id: string;
  readonly locality: string;
  complete(req: Record<string, unknown>): Promise<{
    text: string;
    provider: string;
    modelId: string;
  }>;
}

interface ProvidersModuleLike extends Record<string, unknown> {
  OpenAiAdapter: new (options?: Record<string, unknown>) => ProviderAdapterLike;
  AnthropicAdapter: new (options?: Record<string, unknown>) => ProviderAdapterLike;
  GeminiAdapter: new (options?: Record<string, unknown>) => ProviderAdapterLike;
  LocalLlamaAdapter: new (bridge: Record<string, unknown>) => ProviderAdapterLike;
}

interface ModelRouterLike {
  registerProvider(adapter: ProviderAdapterLike): void;
  bindTask(input: { taskId: string; provider: string; modelId: string }): unknown;
  unbindTask(taskId: string): boolean;
  resolveForTask(taskId?: string, context?: Record<string, unknown>): unknown;
  dispatch(request: Record<string, unknown>): Promise<unknown>;
}

interface ModelRouterModuleLike extends Record<string, unknown> {
  ModelRouter: new (options?: Record<string, unknown>) => ModelRouterLike;
}

interface DataRoutingPolicyLike {
  getRules(): { id: string; mode: string }[];
  removeRule(id: string): boolean;
  evaluate(input: Record<string, unknown>): {
    allowed: boolean;
    mode: string;
    reason: string;
    matchedRuleId?: string;
  };
  evaluateAsync(input: Record<string, unknown>): Promise<{
    allowed: boolean;
    mode: string;
    reason: string;
    matchedRuleId?: string;
  }>;
}

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy: new (options?: Record<string, unknown>) => DataRoutingPolicyLike;
}

interface HybridPipelineLike {
  run(req: Record<string, unknown>): Promise<{
    answer: string;
    usedCloud: boolean;
    excludedPaths: string[];
    scrubbedBrief: string;
  }>;
}

interface HybridPipelineModuleLike extends Record<string, unknown> {
  HybridPipeline: new (options: Record<string, unknown>) => HybridPipelineLike;
}

interface OfflineStateLike {
  online: boolean;
  mode: "normal" | "offline_reduced";
  forcedOffline: boolean;
  queuedJobs: number;
}

interface OfflineCoordinatorLike {
  load(): Promise<void>;
  getState(): OfflineStateLike;
  setOnline(online: boolean, reason?: string): OfflineStateLike;
  setForcedOffline(forced: boolean, reason?: string): OfflineStateLike;
  checkConnectivity(): Promise<OfflineStateLike>;
  guardExternalWebCall(label: string): { allowed: boolean; reason?: string };
  enqueueDeferredJob(input: {
    kind: "web_request" | "cloud_sync" | "remote_mcp" | "cross_device";
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<{ id: string; idempotencyKey: string }>;
  listOutbox(): Promise<{ id: string; idempotencyKey: string; attempts: number }[]>;
  replayOutbox(
    handler?: (job: { id: string; idempotencyKey: string }) => Promise<boolean>,
  ): Promise<{
    replayed: number;
    failed: number;
    remaining: number;
    skippedOffline: boolean;
  }>;
}

interface OfflineModuleLike extends Record<string, unknown> {
  OfflineCoordinator: new (options?: Record<string, unknown>) => OfflineCoordinatorLike;
}

// ---------- Sandbox Lifecycle Management ----------

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) {
      await sb.dispose();
    }
  }
});

// ============================================================================
// Tier 2: R1 Runtime Boundary & Negative Cases (F1.1–F1.5) — 27 Cases
// ============================================================================

describe("R1 Runtime — Tier 2 Boundary & Negative Cases (F1.1–F1.5)", () => {
  // --------------------------------------------------------------------------
  // F1.1 — Unified Background Service Boundaries (6 cases)
  // --------------------------------------------------------------------------
  describe("F1.1 Unified Background Service Boundaries", () => {
    it("1. rejects unauthenticated, empty-token, and equal-length wrong-token IPC frames with -32001", async () => {
      const sb = await makeSandbox("r1-t2-f11-auth");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      const missingTok = await daemon.rawSocketExchange(
        `${JSON.stringify({ id: 1, method: "health", params: {} })}\n`,
      );
      expect(missingTok).toContain("-32001");
      expect(missingTok).toContain("Unauthorized");

      const emptyTok = await daemon.rawSocketExchange(
        `${JSON.stringify({ id: 2, method: "health", params: {}, token: "" })}\n`,
      );
      expect(emptyTok).toContain("-32001");

      const wrongSameLen =
        daemon.token[0] === "a" ? `b${daemon.token.slice(1)}` : `a${daemon.token.slice(1)}`;
      const wrongTok = await daemon.rawSocketExchange(
        `${JSON.stringify({ id: 3, method: "health", params: {}, token: wrongSameLen })}\n`,
      );
      expect(wrongTok).toContain("-32001");
      expect(wrongTok).toContain("Unauthorized");
    });

    it("2. rejects oversized (>1 MiB) and malformed JSON IPC frames without wedging subsequent RPCs", async () => {
      const sb = await makeSandbox("r1-t2-f11-oversize");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      const oversized = `${"x".repeat(1_100_000)}\n`;
      const overRes = await daemon.rawSocketExchange(oversized);
      expect(overRes).toContain("-32600");
      expect(overRes).toContain("1 MiB");

      const malformedRes = await daemon.rawSocketExchange("{not-valid-json\n");
      expect(malformedRes).toContain("-32700");
      expect(malformedRes).toContain("Parse error");

      const health = await daemon.rpc<DaemonHealthLike>("health");
      expect(health.ok).toBe(true);
    });

    it("3. isolates a failing optional subsystem during start and stop without crashing AstraDaemon", async () => {
      const sb = await makeSandbox("r1-t2-f11-subsys-iso");
      const runtimeMod = await probeContractTarget<DaemonRuntimeModuleLike>("daemonRuntime");

      const lifecycle: string[] = [];
      let daemon!: AstraDaemonLike;
      await sb.scopedProcessEnv(async () => {
        daemon = new runtimeMod.AstraDaemon({
          dataDirOverride: sb.dataDir,
          socketPath: sb.daemonSocketPath,
          tokenFile: sb.daemonTokenPath,
          startIpcServer: false,
          skipBackgroundTimers: true,
        });
        sb.onDispose(async () => {
          await daemon.stop();
        });

        daemon.registerSubsystem("good-a", {
          start: () => {
            lifecycle.push("start:good-a");
          },
          stop: () => {
            lifecycle.push("stop:good-a");
          },
        });
        daemon.registerSubsystem("broken-sub", {
          start: () => {
            throw new Error("subsystem-init-boom");
          },
          stop: () => {
            lifecycle.push("stop:broken-sub-should-not-run");
          },
        });
        daemon.registerSubsystem("good-b", {
          start: () => {
            lifecycle.push("start:good-b");
          },
          stop: () => {
            lifecycle.push("stop:good-b");
          },
        });

        await daemon.start();
      });

      const health = await daemon.health();
      expect(health.ok).toBe(true);
      expect(health.subsystems["broken-sub"]).toEqual({
        ok: false,
        detail: "subsystem-init-boom",
      });
      expect(health.subsystems["good-a"]?.ok).toBe(true);
      expect(health.subsystems["good-b"]?.ok).toBe(true);

      await daemon.stop();
      expect(lifecycle).toEqual(["start:good-a", "start:good-b", "stop:good-b", "stop:good-a"]);
    });

    it("4. recovers stale dead socket file with 0o600 and refuses duplicate active DaemonIpcServer", async () => {
      const sb = await makeSandbox("r1-t2-f11-socket-conflict");
      const ipcMod = await probeContractTarget<DaemonIpcModuleLike>("daemonIpcServer");

      await mkdir(join(sb.runtimeDir, "astranavi"), { recursive: true, mode: 0o700 });
      await writeFile(sb.daemonSocketPath, "stale-socket-placeholder", "utf8");

      const srv1 = new ipcMod.DaemonIpcServer({
        socketPath: sb.daemonSocketPath,
        tokenFile: sb.daemonTokenPath,
        handlers: { ping: () => ({ pong: true }) },
      });
      sb.onDispose(async () => {
        await srv1.stop();
      });
      await srv1.start();
      // On Windows the server listens on a named pipe it names after the path
      // (normalizeIpcSocketPath): the stale file there is not its socket, and a pipe has no mode.
      if (process.platform !== "win32") await assertFileMode(sb.daemonSocketPath, 0o600);

      const srv2 = new ipcMod.DaemonIpcServer({
        socketPath: sb.daemonSocketPath,
        tokenFile: sb.daemonTokenPath,
        handlers: { ping: () => ({ pong: true }) },
      });
      sb.onDispose(async () => {
        await srv2.stop();
      });
      await expect(srv2.start()).rejects.toThrow(/already active/i);
    });

    it("5. XML-escapes special characters and quotes spaced paths in macOS, Windows, and Linux service units", async () => {
      await makeSandbox("r1-t2-f11-escaping");
      const unitsMod = await probeContractTarget<ServiceUnitsModuleLike>("daemonServiceUnits");

      const darwin = unitsMod.generateServiceUnit({
        platform: "darwin",
        homeDir: "/Users/O'Connor & Sons",
        nodePath: "/opt/Astra & Node/bin/node",
        cliPath: "/Users/O'Connor & Sons/cli/index.ts",
      });
      expect(darwin.content).toContain("O&apos;Connor &amp; Sons");
      expect(darwin.content).toContain("Astra &amp; Node");

      const win = unitsMod.generateServiceUnit({
        platform: "win32",
        nodePath: "C:\\Program Files\\Astra & Co\\node.exe",
        cliPath: 'C:\\Users\\O"Connor\\cli\\index.ts',
      });
      expect(win.content).toContain("Astra &amp; Co");
      expect(win.content).toContain("&quot;");

      const linux = unitsMod.generateServiceUnit({
        platform: "linux",
        nodePath: "/opt/my node/bin/node",
        cliPath: "/opt/my app/cli/index.ts",
      });
      expect(linux.content).toContain(
        'ExecStart="/opt/my node/bin/node" "/opt/my app/cli/index.ts"',
      );
    });

    it("6. rejects invalid subsystem names and duplicate subsystem registrations synchronously", async () => {
      const sb = await makeSandbox("r1-t2-f11-bad-subsys");
      const runtimeMod = await probeContractTarget<DaemonRuntimeModuleLike>("daemonRuntime");

      await sb.scopedProcessEnv(() => {
        const daemon = new runtimeMod.AstraDaemon({
          dataDirOverride: sb.dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        });
        expect(() => daemon.registerSubsystem("../bad", {})).toThrow(/Invalid subsystem name/i);
        expect(() => daemon.registerSubsystem("bad/name", {})).toThrow(/Invalid subsystem name/i);
        daemon.registerSubsystem("dup", {});
        expect(() => daemon.registerSubsystem("dup", {})).toThrow(/already registered/i);
      });
    });
  });

  // --------------------------------------------------------------------------
  // F1.2 — Linux X11/Wayland & Cross-Platform Parity Boundaries (5 cases)
  // --------------------------------------------------------------------------
  describe("F1.2 Linux X11/Wayland & Cross-Platform Parity Boundaries", () => {
    it("7. gracefully marks RemoteDesktop unavailable on Hyprland and Sway without issuing failing D-Bus CreateSession calls", async () => {
      await makeSandbox("r1-t2-f12-portal-degrade");
      const portalMod = await probeContractTarget<XdgPortalModuleLike>("xdgPortal");

      const createCalls: string[] = [];
      const makeRunner = (backendBus: string, implIfaces: string[]) => {
        return async (program: string, args: readonly string[]): Promise<string> => {
          if (program === "busctl" && args[1] === "introspect") {
            const busName = args[2];
            if (busName === "org.freedesktop.portal.Desktop") {
              return [
                "org.freedesktop.portal.ScreenCast interface - - -",
                "org.freedesktop.portal.GlobalShortcuts interface - - -",
                "org.freedesktop.portal.RemoteDesktop interface - - -",
              ].join("\n");
            }
            if (busName === backendBus) {
              return implIfaces.map((i) => `${i} interface - - -`).join("\n");
            }
          }
          if (program === "busctl" && args[1] === "call" && args[5] === "ListNames") {
            return `as 1 "${backendBus}"`;
          }
          if (program === "busctl" && args[1] === "get-property") {
            return "u 4";
          }
          if (program === "busctl" && args[1] === "call" && args[5] === "CreateSession") {
            createCalls.push(args.join(" "));
            return 'o "/org/freedesktop/portal/desktop/request/1/1"';
          }
          throw new Error(`Unexpected command ${program}`);
        };
      };

      const hypr = new portalMod.XdgDesktopPortalAdapter({
        env: {
          XDG_CURRENT_DESKTOP: "Hyprland",
          XDG_SESSION_TYPE: "wayland",
          WAYLAND_DISPLAY: "wayland-1",
        },
        runner: makeRunner("org.freedesktop.impl.portal.desktop.hyprland", [
          "org.freedesktop.impl.portal.ScreenCast",
          "org.freedesktop.impl.portal.GlobalShortcuts",
        ]),
      });
      const hyprCaps = await hypr.probe();
      expect(hyprCaps.compositor).toBe("hyprland");
      expect(hyprCaps.screenCast.available).toBe(true);
      expect(hyprCaps.remoteDesktop.available).toBe(false);
      expect(hyprCaps.notices.length).toBeGreaterThan(0);

      const hyprRd = await hypr.createRemoteDesktopSession();
      expect(hyprRd.ok).toBe(false);
      expect(hyprRd.unsupported).toBe(true);

      const sway = new portalMod.XdgDesktopPortalAdapter({
        env: {
          XDG_CURRENT_DESKTOP: "sway",
          XDG_SESSION_TYPE: "wayland",
          WAYLAND_DISPLAY: "wayland-1",
        },
        runner: makeRunner("org.freedesktop.impl.portal.desktop.wlr", [
          "org.freedesktop.impl.portal.ScreenCast",
        ]),
      });
      const swayCaps = await sway.probe();
      expect(swayCaps.compositor).toBe("sway");
      expect(swayCaps.remoteDesktop.available).toBe(false);
      expect(swayCaps.globalShortcuts.available).toBe(false);
      const swayRd = await sway.createRemoteDesktopSession();
      expect(swayRd.ok).toBe(false);
      expect(swayRd.unsupported).toBe(true);

      expect(createCalls).toHaveLength(0);
    });

    it("8. handles unreachable portal daemon, rejects injected PipeWire node IDs, and rejects empty GlobalShortcuts", async () => {
      await makeSandbox("r1-t2-f12-portal-unreachable");
      const portalMod = await probeContractTarget<XdgPortalModuleLike>("xdgPortal");

      const unreachable = new portalMod.XdgDesktopPortalAdapter({
        env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0" },
        runner: async () => {
          throw new Error("D-Bus session bus unavailable");
        },
      });
      const caps = await unreachable.probe();
      expect(caps.portalDaemonAvailable).toBe(false);
      expect(caps.screenCast.available).toBe(false);
      expect(caps.remoteDesktop.available).toBe(false);

      expect(portalMod.parsePipeWireNodeId("u 0")).toBeNull();
      expect(portalMod.parsePipeWireNodeId("not-a-node; rm -rf /")).toBeNull();
      expect(portalMod.parsePipeWireNodeId('{"node_id": 42}')).toBe(42);

      const gsPortal = new portalMod.XdgDesktopPortalAdapter({
        env: {
          XDG_CURRENT_DESKTOP: "KDE",
          XDG_SESSION_TYPE: "wayland",
          WAYLAND_DISPLAY: "wayland-0",
        },
        runner: async (program, args) => {
          if (program === "busctl" && args[1] === "introspect") {
            if (args[2] === "org.freedesktop.impl.portal.desktop.kde") {
              return "org.freedesktop.impl.portal.GlobalShortcuts interface - - -";
            }
            return "org.freedesktop.portal.GlobalShortcuts interface - - -";
          }
          if (program === "busctl" && args[1] === "call" && args[5] === "ListNames") {
            return 'as 1 "org.freedesktop.impl.portal.desktop.kde"';
          }
          if (program === "busctl" && args[1] === "get-property") {
            return "u 2";
          }
          return "";
        },
      });
      const emptyBind = await gsPortal.bindGlobalShortcuts([]);
      expect(emptyBind.ok).toBe(false);
      expect(emptyBind.reason).toContain("At least one shortcut");
    });

    it("9. refuses window ID injection and zero XIDs (`0x0`, `0x000`) in actOnWindow without invoking runner", async () => {
      const sb = await makeSandbox("r1-t2-f12-xid-inject");
      const desktopMod = await probeTargetModule<DesktopModuleLike>(
        "src/core/desktop.ts",
        "Desktop",
        ["actOnWindow"],
      );

      let runnerCalls = 0;
      const trackingRunner = async (): Promise<string> => {
        runnerCalls += 1;
        return "";
      };

      const x11Env = { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" };
      expect(
        await desktopMod.actOnWindow(sb.tmpDir, "0x123;rm -rf /", "focus", {
          env: x11Env,
          runner: trackingRunner,
        }),
      ).toBe(false);
      expect(
        await desktopMod.actOnWindow(sb.tmpDir, "0x0", "close", {
          env: x11Env,
          runner: trackingRunner,
        }),
      ).toBe(false);
      expect(
        await desktopMod.actOnWindow(sb.tmpDir, "0x000", "minimize", {
          env: x11Env,
          runner: trackingRunner,
        }),
      ).toBe(false);

      const hyprEnv = { HYPRLAND_INSTANCE_SIGNATURE: "h1" };
      expect(
        await desktopMod.actOnWindow(sb.tmpDir, "0x123;rm -rf /", "focus", {
          env: hyprEnv,
          runner: trackingRunner,
        }),
      ).toBe(false);
      expect(
        await desktopMod.actOnWindow(sb.tmpDir, "0x0", "focus", {
          env: hyprEnv,
          runner: trackingRunner,
        }),
      ).toBe(false);

      const swayEnv = { SWAYSOCK: "/tmp/sway.sock" };
      expect(
        await desktopMod.actOnWindow(sb.tmpDir, "not-a-number", "focus", {
          env: swayEnv,
          runner: trackingRunner,
        }),
      ).toBe(false);

      expect(runnerCalls).toBe(0);
    });

    it("10. blocks circular Hands/LinuxPlatformAdapter reference and exercises Wayland & X11 screenCapture fallback chains", async () => {
      const sb = await makeSandbox("r1-t2-f12-circular-capture");
      const linuxMod = await probeContractTarget<LinuxPlatformModuleLike>("linuxPlatform");
      const handsMod = await probeTargetModule<HandsModuleLike>("src/core/hands.ts", "Hands", [
        "Hands",
      ]);

      const dummyAdapter = new linuxMod.LinuxPlatformAdapter({ scriptDir: sb.tmpDir });
      sb.onDispose(() => dummyAdapter.dispose?.());
      const wrappedHands = new handsMod.Hands({
        script: join(sb.tmpDir, "unused-hands.py"),
        adapter: dummyAdapter,
      });
      sb.onDispose(async () => {
        await wrappedHands.dispose();
      });
      expect(
        () => new linuxMod.LinuxPlatformAdapter({ scriptDir: sb.tmpDir, hands: wrappedHands }),
      ).toThrow(/Circular/i);

      // Wayland fallback chain: spectacle -> grim -> gnome-screenshot -> portal -> import
      const waylandAttempted: string[] = [];
      const waylandLinux = new linuxMod.LinuxPlatformAdapter({
        scriptDir: sb.tmpDir,
        env: { XDG_SESSION_TYPE: "wayland", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" },
        portal: {
          captureScreenFrame: async () => {
            waylandAttempted.push("portal-called");
            return { ok: false, unsupported: true };
          },
        },
        runner: async (program: string) => {
          waylandAttempted.push(program);
          throw new Error(`${program} missing`);
        },
      });
      sb.onDispose(() => waylandLinux.dispose?.());

      await expect(
        waylandLinux.screenCapture.captureScreen(join(sb.tmpDir, "w.png")),
      ).rejects.toThrow(/tried: spectacle, grim, gnome-screenshot, xdg-portal-screencast, import/);
      expect(waylandAttempted).toEqual([
        "spectacle",
        "grim",
        "gnome-screenshot",
        "portal-called",
        "import",
      ]);

      // X11 fallback chain: spectacle -> import -> scrot -> ffmpeg
      const x11Attempted: string[] = [];
      const x11Linux = new linuxMod.LinuxPlatformAdapter({
        scriptDir: sb.tmpDir,
        env: { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" },
        runner: async (program: string) => {
          x11Attempted.push(program);
          throw new Error(`${program} missing`);
        },
      });
      sb.onDispose(() => x11Linux.dispose?.());

      await expect(x11Linux.screenCapture.captureScreen(join(sb.tmpDir, "x.png"))).rejects.toThrow(
        /tried: spectacle, import, scrot, ffmpeg/,
      );
      expect(x11Attempted).toEqual(["spectacle", "import", "scrot", "ffmpeg"]);
    });

    it("11. enforces BridgeMobileRuntimeAdapter SSRF/cleartext, 25-item outbox cap, cert pinning, and approvalId rules", async () => {
      await makeSandbox("r1-t2-f12-mobile-bounds");
      const mobileMod = await probeContractTarget<MobileModuleLike>("mobilePlatform");

      for (const badUrl of [
        "http://192.168.1.50:47821",
        "https://169.254.169.254/latest",
        "http://0.0.0.0:47821",
        "https://[::ffff:169.254.169.254]:47821",
        "https://user:pass@192.168.1.50:47821",
        "https://8.8.8.8:47821",
      ]) {
        expect(mobileMod.isPrivateLanStationUrl(badUrl)).toBe(false);
      }
      expect(mobileMod.isPrivateLanStationUrl("https://192.168.1.50:47821")).toBe(true);
      expect(mobileMod.isPrivateLanStationUrl("http://127.0.0.1:47821")).toBe(true);

      const mobile = mobileMod.createMobileRuntimeAdapter({ platform: "android" });
      await expect(
        mobile.outbox.flush({ baseUrl: "https://8.8.8.8:47821", bearerToken: "t" }),
      ).rejects.toThrow(/non-LAN\/non-HTTPS/i);

      for (let i = 1; i <= 30; i += 1) {
        await mobile.outbox.enqueue({ text: `msg-${i}` });
      }
      const listed = await mobile.outbox.list();
      expect(listed).toHaveLength(25);
      expect(listed[0]?.text).toBe("msg-6");
      expect(listed[24]?.text).toBe("msg-30");

      expect(mobile.stationLink.verifyPinnedCert("abcd", "abcd")).toBe(false);
      expect(mobile.stationLink.verifyPinnedCert("a".repeat(64), "b".repeat(64))).toBe(false);

      await expect(
        mobile.notifications.presentAlert({
          id: "a1",
          title: "Approve",
          body: "Confirm",
          approvalId: "bad id!",
        }),
      ).rejects.toThrow(/Invalid mobile approvalId/i);
    });
  });

  // --------------------------------------------------------------------------
  // F1.3 — Per-Task Model Switching Boundaries (6 cases)
  // --------------------------------------------------------------------------
  describe("F1.3 Per-Task Model Switching Boundaries", () => {
    it("12. protects default task from unbind and rejects unknown providers across Router, Daemon RPC, and CLI", async () => {
      const sb = await makeSandbox("r1-t2-f13-unknown-provider");
      const routerMod = await probeContractTarget<ModelRouterModuleLike>("modelRouter");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      const router = new routerMod.ModelRouter();
      expect(router.unbindTask("default")).toBe(false);

      await expect(
        daemon.rpc("model.bindTask", { taskId: "t1", provider: "bogus", modelId: "x" }),
      ).rejects.toThrow(/Invalid provider/i);

      await expect(
        daemon.rpc("chat.send", { taskId: "t1", text: "hi", modelOverride: "bogus:x" }),
      ).rejects.toThrow(/Invalid modelOverride/i);

      const cliRes = await spawnAstraCli(sb, ["models", "bind", "t1", "invalid"]);
      expect(cliRes.exitCode).toBe(1);
      expect(cliRes.stderr).toContain("Model spec must be <provider:modelId>");
    });

    it("13. never places Gemini API key in URL query string and redacts it from HTTP error messages", async () => {
      const sb = await makeSandbox("r1-t2-f13-gemini-redact");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const secretKey = "AIzaSySecretKeyEchoedInError987654321";
      let seenUrl = "";

      const srv = await createLocalTestHttpServer(sb, (req, res) => {
        seenUrl = req.url;
        const body = JSON.stringify({ error: { message: `Bad key ${secretKey}` } });
        res.writeHead(500, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
        });
        res.end(body);
      });

      const gemini = new providersMod.GeminiAdapter({
        baseUrl: srv.baseUrl,
        apiKey: secretKey,
        model: "gemini-2.5-flash",
      });

      let caught: Error | null = null;
      try {
        await gemini.complete({
          taskId: "gem-err",
          messages: [{ role: "user", content: "hello" }],
          dataClassification: "workspace",
        });
      } catch (err) {
        caught = err instanceof Error ? err : new Error(String(err));
      }

      expect(caught).not.toBeNull();
      expect(seenUrl).not.toContain("key=");
      expect(seenUrl).not.toContain(secretKey);
      assertNoSecretsInOutput(caught?.message ?? "", [secretKey]);
    });

    it("14. fails closed when strictPinned / allowFallback:false cannot use the pinned provider", async () => {
      const sb = await makeSandbox("r1-t2-f13-strict-pinned");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const policyMod = await probeContractTarget<DataRoutingModuleLike>("dataRoutingPolicy");
      const routerMod = await probeContractTarget<ModelRouterModuleLike>("modelRouter");

      const router = new routerMod.ModelRouter({
        dataRoutingPolicy: new policyMod.DataRoutingPolicy({
          home: sb.homeDir,
          workspace: sb.workspaceDir,
        }),
      });
      router.registerProvider(
        new providersMod.LocalLlamaAdapter({
          createNativeSession: async () => ({
            getChatHistory: () => [],
            setChatHistory: () => undefined,
            prompt: async () => "local",
            dispose: () => undefined,
          }),
          sideQuestion: async () => "local",
          isAvailable: async () => ({ ok: true }),
          getModelLabel: () => "Local",
          getContextWindow: () => 8192,
        }),
      );
      router.registerProvider(new providersMod.AnthropicAdapter({ apiKey: "sk-ant-strict" }));

      router.bindTask({ taskId: "missing-prov", provider: "gemini", modelId: "gemini-2.5-pro" });
      expect(() => router.resolveForTask("missing-prov", { strictPinned: true })).toThrow(
        /not registered/i,
      );

      router.bindTask({
        taskId: "blocked-prov",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      });
      expect(() =>
        router.resolveForTask("blocked-prov", {
          paths: ["~/finance/locked.csv"],
          strictPinned: true,
        }),
      ).toThrow(/Data routing policy blocked/i);

      await expect(
        router.dispatch({
          taskId: "blocked-prov",
          messages: [{ role: "user", content: "read finance" }],
          paths: ["~/finance/locked.csv"],
          dataClassification: "workspace",
          allowFallback: false,
        }),
      ).rejects.toThrow(/Data routing policy blocked/i);
    });

    it("15. sends Qwen3.5 `enable_thinking: false` on loopback OpenAI and retries cleanly on 400 rejecting chat_template_kwargs", async () => {
      const sb = await makeSandbox("r1-t2-f13-thinking-retry");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");

      const seenPayloads: Record<string, unknown>[] = [];
      const srv = await createLocalTestHttpServer(sb, (req, res) => {
        const body = req.jsonBody() as Record<string, unknown>;
        seenPayloads.push(body);
        if (seenPayloads.length === 1) {
          const err = JSON.stringify({
            error: { message: "Unknown field: chat_template_kwargs" },
          });
          res.writeHead(400, {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(err)),
          });
          res.end(err);
          return;
        }
        const ok = JSON.stringify({
          choices: [{ message: { role: "assistant", content: "retried-ok" } }],
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(ok)),
        });
        res.end(ok);
      });

      const adapter = new providersMod.OpenAiAdapter({
        baseUrl: `${srv.baseUrl}/v1`,
        model: "qwen3.5:9b",
      });
      const res = await adapter.complete({
        taskId: "qwen-retry",
        messages: [{ role: "user", content: "ping" }],
        dataClassification: "workspace",
      });

      expect(res.text).toBe("retried-ok");
      expect(seenPayloads).toHaveLength(2);
      expect(seenPayloads[0]?.["chat_template_kwargs"]).toEqual({ enable_thinking: false });
      expect(Object.hasOwn(seenPayloads[1] ?? {}, "chat_template_kwargs")).toBe(false);
    });

    it("16. does NOT silently retry OpenAiAdapter on unrelated HTTP 400 errors", async () => {
      const sb = await makeSandbox("r1-t2-f13-no-retry-400");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");

      const srv = await createLocalTestHttpServer(sb, (_req, res) => {
        const err = JSON.stringify({ error: { message: "context length exceeded" } });
        res.writeHead(400, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(err)),
        });
        res.end(err);
      });

      const adapter = new providersMod.OpenAiAdapter({
        baseUrl: `${srv.baseUrl}/v1`,
        model: "qwen3.5:9b",
      });

      await expect(
        adapter.complete({
          taskId: "no-retry",
          messages: [{ role: "user", content: "too long" }],
          dataClassification: "workspace",
        }),
      ).rejects.toThrow(/context length exceeded/);
      expect(srv.requests()).toHaveLength(1);
    });

    it("17. rejects SSRF, unspecified, credentialed-URL, and file:// provider endpoints at construction", async () => {
      await makeSandbox("r1-t2-f13-ssrf-urls");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");

      for (const badUrl of [
        "http://169.254.169.254/latest",
        "http://0.0.0.0:8080",
        "https://user:pass@api.openai.com/v1",
        "file:///etc/passwd",
      ]) {
        expect(() => new providersMod.OpenAiAdapter({ baseUrl: badUrl })).toThrow();
        expect(() => new providersMod.AnthropicAdapter({ baseUrl: badUrl })).toThrow();
        expect(() => new providersMod.GeminiAdapter({ baseUrl: badUrl })).toThrow();
      }
    });
  });

  // --------------------------------------------------------------------------
  // F1.4 — Local-vs-Cloud Data-Kind Routing Boundaries (5 cases)
  // --------------------------------------------------------------------------
  describe("F1.4 Local-vs-Cloud Data-Kind Routing Boundaries", () => {
    it("18. blocks symlink escapes, `..` traversal, and `file://` URL bypasses into ~/finance/** with 0 outbound HTTP calls", async () => {
      const sb = await makeSandbox("r1-t2-f14-symlink-escape");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const policyMod = await probeContractTarget<DataRoutingModuleLike>("dataRoutingPolicy");
      const routerMod = await probeContractTarget<ModelRouterModuleLike>("modelRouter");

      const financeDir = join(sb.homeDir, "finance");
      await mkdir(financeDir, { recursive: true, mode: 0o700 });
      const realCsv = join(financeDir, "real.csv");
      await writeFile(realCsv, "secret-balance,100000\n", "utf8");

      const linkPath = join(sb.workspaceDir, "link.csv");
      await symlink(realCsv, linkPath);

      const policy = new policyMod.DataRoutingPolicy({
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      });

      const symlinkDecision = await policy.evaluateAsync({
        paths: [linkPath],
        targetLocality: "remote-internet",
        targetProvider: "openai",
      });
      expect(symlinkDecision.allowed).toBe(false);
      expect(symlinkDecision.mode).toBe("local-only");

      const traversalDecision = await policy.evaluateAsync({
        paths: ["../home/finance/real.csv"],
        targetLocality: "remote-internet",
        targetProvider: "openai",
      });
      expect(traversalDecision.allowed).toBe(false);
      expect(traversalDecision.mode).toBe("local-only");

      const fileUrlDecision = await policy.evaluateAsync({
        paths: [`file://${realCsv}`],
        targetLocality: "remote-internet",
        targetProvider: "openai",
      });
      expect(fileUrlDecision.allowed).toBe(false);
      expect(fileUrlDecision.mode).toBe("local-only");

      const cloudStub = await createLoopbackOpenAiServer(sb, () => "leak");
      let remoteFetchCalled = 0;
      const remoteOpenAi = new providersMod.OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-test-remote",
        fetchImpl: async () => {
          remoteFetchCalled += 1;
          throw new Error("Remote fetch must never be called");
        },
      });
      const router = new routerMod.ModelRouter({ dataRoutingPolicy: policy });
      router.registerProvider(remoteOpenAi);
      router.bindTask({ taskId: "escape-test", provider: "openai", modelId: "gpt-4.1" });

      await assertLocalOnlyFailClosed(
        () =>
          router.dispatch({
            taskId: "escape-test",
            paths: [linkPath],
            messages: [{ role: "user", content: "read link" }],
            dataClassification: "workspace",
            allowFallback: false,
          }),
        cloudStub,
      );
      expect(remoteFetchCalled).toBe(0);
    });

    it("19. prevents disabling or weakening locked default routing rules via RPC or DataRoutingPolicy API", async () => {
      const sb = await makeSandbox("r1-t2-f14-locked-rules");
      const policyMod = await probeContractTarget<DataRoutingModuleLike>("dataRoutingPolicy");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      await expect(
        daemon.rpc("routing.setPolicy", { rules: [], preserveLockedDefaults: false }),
      ).rejects.toThrow(/cannot be disabled/i);

      const updated = await daemon.rpc<{ rules: { id: string; mode: string }[] }>(
        "routing.setPolicy",
        {
          rules: [
            {
              id: "default-finance-lock",
              priority: 1000,
              pathGlobs: ["~/finance/**"],
              mode: "cloud-allowed",
            },
          ],
        },
      );
      const financeRule = updated.rules.find((r) => r.id === "default-finance-lock");
      expect(financeRule?.mode).toBe("local-only");

      const policy = new policyMod.DataRoutingPolicy({
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      });
      expect(policy.removeRule("default-finance-lock")).toBe(false);
    });

    it("20. hard-locks password manager apps and credential/key file patterns to local-only across LAN and internet", async () => {
      const sb = await makeSandbox("r1-t2-f14-secrets-apps");
      const policyMod = await probeContractTarget<DataRoutingModuleLike>("dataRoutingPolicy");

      const policy = new policyMod.DataRoutingPolicy({
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      });

      const sensitiveInputs = [
        { apps: ["1Password"] },
        { apps: ["KeePassXC"] },
        { paths: ["project/.env.production"] },
        { paths: ["certs/server.pem"] },
        { paths: [".ssh/id_ed25519"] },
      ];

      for (const input of sensitiveInputs) {
        for (const locality of ["remote-internet", "private-lan"] as const) {
          const decision = policy.evaluate({ ...input, targetLocality: locality });
          expect(decision.mode).toBe("local-only");
          expect(decision.allowed).toBe(false);
        }
      }
    });

    it("21. enforces defense-in-depth fail-closed guard inside OpenAiAdapter, AnthropicAdapter, and GeminiAdapter", async () => {
      const sb = await makeSandbox("r1-t2-f14-adapter-guard");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");

      let fetchHits = 0;
      const failingFetch = async (): Promise<Response> => {
        fetchHits += 1;
        throw new Error("Network must never be reached for local-only classification");
      };
      const cloudStub = await createLocalTestHttpServer(sb);

      const openai = new providersMod.OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-oa-guard",
        fetchImpl: failingFetch,
      });
      const anthropic = new providersMod.AnthropicAdapter({
        apiKey: "sk-ant-guard",
        fetchImpl: failingFetch,
      });
      const gemini = new providersMod.GeminiAdapter({
        apiKey: "AIza-gem-guard",
        fetchImpl: failingFetch,
      });

      for (const adapter of [openai, anthropic, gemini]) {
        const err = await assertLocalOnlyFailClosed(
          () =>
            adapter.complete({
              taskId: "guard-test",
              messages: [{ role: "user", content: "secret" }],
              dataClassification: "local-only",
            }),
          cloudStub,
        );
        expect(err.message).toMatch(/Fail-closed routing violation/i);
      }
      expect(fetchHits).toBe(0);
    });

    it("22. excludes VaultRag items matching ~/finance/** via candidatePaths even when display path is relative", async () => {
      const sb = await makeSandbox("r1-t2-f14-dual-candidate");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const policyMod = await probeContractTarget<DataRoutingModuleLike>("dataRoutingPolicy");
      const hybridMod = await probeContractTarget<HybridPipelineModuleLike>("hybridPipeline");

      const financeNotes = join(sb.homeDir, "finance", "notes.md");
      const cloudSrv = await createLoopbackOpenAiServer(sb, (body) => {
        expect(JSON.stringify(body)).not.toContain("TOP_SECRET_BANK_PIN");
        return "safe-cloud-reply";
      });

      const localAdapter = new providersMod.LocalLlamaAdapter({
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local-reply",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local-reply",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Local",
        getContextWindow: () => 8192,
      });
      const cloudAdapter = new providersMod.OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "cloud-key",
        fetchImpl: (url: string | URL | Request, init?: RequestInit) => {
          const rawUrl = typeof url === "string" ? url : url.toString();
          return fetch(rawUrl.replace("https://api.openai.com", cloudSrv.baseUrl), init);
        },
      });

      const pipeline = new hybridMod.HybridPipeline({
        localAdapter,
        cloudAdapter,
        dataRoutingPolicy: new policyMod.DataRoutingPolicy({
          home: sb.homeDir,
          workspace: sb.workspaceDir,
        }),
        home: sb.homeDir,
      });

      const res = await pipeline.run({
        taskId: "candidate-filter",
        query: "Review notes",
        items: [
          {
            id: "vault-fin",
            sourceKind: "vault",
            path: "notes.md",
            candidatePaths: [financeNotes],
            text: "TOP_SECRET_BANK_PIN=9944",
          },
          {
            id: "ws-doc",
            sourceKind: "document",
            path: join(sb.workspaceDir, "readme.md"),
            text: "Public workspace summary.",
          },
        ],
      });

      expect(res.usedCloud).toBe(true);
      expect(res.excludedPaths).toContain("notes.md");
      expect(res.scrubbedBrief).not.toContain("TOP_SECRET_BANK_PIN");
    });
  });

  // --------------------------------------------------------------------------
  // F1.5 — Offline Reduced Mode Boundaries (5 cases)
  // --------------------------------------------------------------------------
  describe("F1.5 Offline Reduced Mode Boundaries", () => {
    it("23. deduplicates idempotencyKey in outbox and recovers gracefully from corrupt outbox JSON on load", async () => {
      const sb = await makeSandbox("r1-t2-f15-dedup-corrupt");
      const offlineMod = await probeContractTarget<OfflineModuleLike>("offlineCoordinator");
      const outboxFile = join(sb.dataDir, "offline-outbox.json");

      const coord1 = new offlineMod.OfflineCoordinator({ outboxFile, initialOnline: false });
      const first = await coord1.enqueueDeferredJob({
        kind: "cloud_sync",
        idempotencyKey: "same-key-1",
        payload: { seq: 1 },
      });
      const dup = await coord1.enqueueDeferredJob({
        kind: "cloud_sync",
        idempotencyKey: "same-key-1",
        payload: { seq: 2 },
      });
      expect(dup.id).toBe(first.id);
      expect(coord1.getState().queuedJobs).toBe(1);

      await writeFile(outboxFile, "{corrupt-json-not-array", "utf8");
      const coord2 = new offlineMod.OfflineCoordinator({ outboxFile, initialOnline: false });
      await expect(coord2.load()).resolves.toBeUndefined();
      expect(coord2.getState().queuedJobs).toBe(0);
    });

    it("24. skips replay while offline and retains partially failed jobs with incremented attempts", async () => {
      const sb = await makeSandbox("r1-t2-f15-partial-replay");
      const offlineMod = await probeContractTarget<OfflineModuleLike>("offlineCoordinator");
      const outboxFile = join(sb.dataDir, "offline-outbox.json");

      const coord = new offlineMod.OfflineCoordinator({
        outboxFile,
        forcedOffline: true,
        initialOnline: true,
      });
      await coord.enqueueDeferredJob({
        kind: "web_request",
        idempotencyKey: "k-ok",
        payload: { n: 1 },
      });
      await coord.enqueueDeferredJob({
        kind: "web_request",
        idempotencyKey: "k-fail",
        payload: { n: 2 },
      });

      const skipped = await coord.replayOutbox(async () => true);
      expect(skipped).toEqual({
        replayed: 0,
        failed: 0,
        remaining: 2,
        skippedOffline: true,
      });

      coord.setForcedOffline(false);
      const partial = await coord.replayOutbox(async (job) => {
        if (job.idempotencyKey === "k-fail") {
          throw new Error("transient failure");
        }
        return true;
      });
      expect(partial).toEqual({
        replayed: 1,
        failed: 1,
        remaining: 1,
        skippedOffline: false,
      });

      const remaining = await coord.listOutbox();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.idempotencyKey).toBe("k-fail");
      expect(remaining[0]?.attempts).toBe(1);
    });

    it("25. keeps forcedOffline active even when setOnline(true) or probeConnectivity() returns true", async () => {
      await makeSandbox("r1-t2-f15-forced-override");
      const offlineMod = await probeContractTarget<OfflineModuleLike>("offlineCoordinator");

      const coord = new offlineMod.OfflineCoordinator({
        forcedOffline: true,
        probeConnectivity: async () => true,
      });

      expect(coord.setOnline(true)).toMatchObject({
        online: false,
        mode: "offline_reduced",
        forcedOffline: true,
      });
      expect(await coord.checkConnectivity()).toMatchObject({
        online: false,
        mode: "offline_reduced",
        forcedOffline: true,
      });

      coord.setForcedOffline(false);
      expect(await coord.checkConnectivity()).toMatchObject({
        online: true,
        mode: "normal",
        forcedOffline: false,
      });
    });

    it("26. fails safe to offline_reduced when probeConnectivity throws a network error", async () => {
      await makeSandbox("r1-t2-f15-probe-throws");
      const offlineMod = await probeContractTarget<OfflineModuleLike>("offlineCoordinator");

      const coord = new offlineMod.OfflineCoordinator({
        initialOnline: true,
        // Auto-detection is off unless asked for; this coordinator probes.
        autoDetect: true,
        probeConnectivity: async () => {
          throw new Error("ECONNREFUSED");
        },
      });

      const state = await coord.checkConnectivity();
      expect(state.online).toBe(false);
      expect(state.mode).toBe("offline_reduced");
    });

    it("27. short-circuits external web access in AstraDaemon when offline reduced mode is forced on", async () => {
      const sb = await makeSandbox("r1-t2-f15-daemon-web-guard");
      const runtimeMod = await probeContractTarget<DaemonRuntimeModuleLike>("daemonRuntime");
      const webStub = await createLocalTestHttpServer(sb);

      let daemon!: AstraDaemonLike;
      await sb.scopedProcessEnv(async () => {
        daemon = new runtimeMod.AstraDaemon({
          dataDirOverride: sb.dataDir,
          socketPath: sb.daemonSocketPath,
          tokenFile: sb.daemonTokenPath,
          startIpcServer: false,
          skipBackgroundTimers: true,
        });
        sb.onDispose(async () => {
          await daemon.stop();
        });
        await daemon.start();
      });

      const offline = daemon.getOfflineCoordinator();
      expect(offline).not.toBeNull();
      const forcedState = offline?.setForcedOffline(true);
      expect(forcedState?.mode).toBe("offline_reduced");

      const readGuard = offline?.guardExternalWebCall(`read_web_page(${webStub.baseUrl}/page)`);
      expect(readGuard?.allowed).toBe(false);
      expect(readGuard?.reason).toContain("Offline reduced mode");

      const searchGuard = offline?.guardExternalWebCall("web_search");
      expect(searchGuard?.allowed).toBe(false);
      assertZeroAiCalls(webStub);
    });
  });
});

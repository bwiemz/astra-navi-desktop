import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  REPO_ROOT,
  assertFileMode,
  assertNoSecretsInOutput,
  assertSanitizedOutboundPayload,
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
import { sealedConfigJsonOnDisk } from "../../helpers/sealedConfig.ts";

// ---------- Structural Interfaces for Dynamically Probed Modules ----------

interface DaemonHealthLike {
  ok: boolean;
  pid: number;
  startedAt: string | null;
  uptimeMs: number;
  safeMode: boolean;
  offline: { mode: string; online: boolean; queuedJobs: number } | null;
  subsystems: Record<string, { ok: boolean; detail?: string }>;
}

interface DaemonStatusLike {
  health: DaemonHealthLike;
  workspaceDir: string;
  dataDir: string;
  socketPath: string | null;
  memoryCount: number;
}

interface MemoryStoreLike {
  save(entry: {
    kind: string;
    text: string;
    provenanceClass?: string;
    source?: string;
  }): Promise<{ memory: { id: string; text: string } }>;
  search(query: string, limit?: number): { id: string; text: string }[];
  all(): { id: string; text: string }[];
}

interface HerStoreLike {
  isOpen: boolean;
}

interface AstraDaemonLike {
  start(): Promise<void>;
  stop(): Promise<void>;
  health(): Promise<DaemonHealthLike>;
  status(): Promise<DaemonStatusLike>;
  registerSubsystem(
    name: string,
    hooks: {
      start?: (ctx: Record<string, unknown>) => Promise<void> | void;
      stop?: (ctx: Record<string, unknown>) => Promise<void> | void;
      health?: () => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string };
      rpcHandlers?: Record<string, (params: Record<string, unknown>) => Promise<unknown> | unknown>;
    },
  ): void;
  getMemoryStore(): MemoryStoreLike | null;
  getStore(): HerStoreLike | null;
  getIpcServer(): { getToken(): string; socketPath: string } | null;
}

interface DaemonRuntimeModuleLike extends Record<string, unknown> {
  AstraDaemon: new (options?: Record<string, unknown>) => AstraDaemonLike;
}

interface DaemonIpcClientLike {
  connect(): Promise<void>;
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  close(): Promise<void>;
}

interface DaemonIpcModuleLike extends Record<string, unknown> {
  DaemonIpcClient: new (options?: Record<string, unknown>) => DaemonIpcClientLike;
}

interface ServiceUnitsModuleLike extends Record<string, unknown> {
  installServiceUnit(options?: Record<string, unknown>): Promise<{
    platform: string;
    unitName: string;
    targetPath: string;
    content: string;
    installed: boolean;
    systemCommandRan: boolean;
  }>;
  uninstallServiceUnit(
    options?: Record<string, unknown>,
  ): Promise<{ targetPath: string; removed: boolean }>;
}

interface PlatformAdapterLike {
  readonly platform: "linux" | "win32" | "darwin";
  abilities?(): Promise<{ controls: boolean; controlsProblem: string; input: boolean }>;
  rest?(): Promise<void>;
  dispose?(): void;
}

interface PlatformAdapterModuleLike extends Record<string, unknown> {
  createPlatformAdapter(options: Record<string, unknown>): PlatformAdapterLike;
}

interface LinuxPlatformModuleLike extends Record<string, unknown> {
  LinuxPlatformAdapter: new (options: Record<string, unknown>) => PlatformAdapterLike;
  parsePipeWireStreams(pwDumpJson: string): { id: string; app: string; mediaName: string }[];
}

interface XdgPortalCapabilitiesLike {
  portalDaemonAvailable: boolean;
  compositor: string;
  desktop: string;
  sessionType: string;
  isWayland: boolean;
  isFlatpak: boolean;
  detectedBackends: string[];
  screenCast: { available: boolean; name: string };
  globalShortcuts: { available: boolean; name: string };
  remoteDesktop: { available: boolean; name: string };
  notices: string[];
}

interface XdgPortalModuleLike extends Record<string, unknown> {
  XdgDesktopPortalAdapter: new (options?: Record<string, unknown>) => {
    probe(force?: boolean): Promise<XdgPortalCapabilitiesLike>;
  };
  summarizeXdgPortalCapabilities(caps: XdgPortalCapabilitiesLike): string;
}

interface HandsInstanceLike {
  abilities(): Promise<{ controls: boolean; controlsProblem: string; input: boolean }>;
  rest(): Promise<void>;
  dispose(): Promise<void>;
}

interface HandsModuleLike extends Record<string, unknown> {
  Hands: new (options: { script: string; python?: string }) => HandsInstanceLike;
  selectLinuxHandsBackend(probe: {
    hasPython: boolean;
    hasScript: boolean;
    nativeBin: string | null;
    hasXdotool: boolean;
    hasWtype: boolean;
    forcePython?: boolean;
    preferNative?: boolean;
  }): "python" | "native";
}

interface DesktopLayoutLike {
  windows: {
    id: string;
    title: string;
    app: string;
    active: boolean;
    minimized: boolean;
    pid: number;
    x: number;
    y: number;
    width: number;
    height: number;
  }[];
  width: number;
  height: number;
}

interface DesktopModuleLike extends Record<string, unknown> {
  detectLinuxWindowBackend(env?: NodeJS.ProcessEnv): string;
  desktopLayout(
    scriptDir: string,
    options?: {
      env?: NodeJS.ProcessEnv;
      runner?: (
        program: string,
        args: readonly string[],
        timeoutMs?: number,
        stdinText?: string,
      ) => Promise<string>;
    },
  ): Promise<DesktopLayoutLike>;
  windowAt(
    scriptDir: string,
    x: number,
    y: number,
    options?: {
      env?: NodeJS.ProcessEnv;
      runner?: (
        program: string,
        args: readonly string[],
        timeoutMs?: number,
        stdinText?: string,
      ) => Promise<string>;
    },
  ): Promise<{ id: string; app: string; title: string } | null>;
  actOnWindow(
    scriptDir: string,
    id: string,
    action: "focus" | "minimize" | "maximize" | "close",
    options?: {
      env?: NodeJS.ProcessEnv;
      runner?: (
        program: string,
        args: readonly string[],
        timeoutMs?: number,
        stdinText?: string,
      ) => Promise<string>;
    },
  ): Promise<boolean>;
}

interface MobileRuntimeAdapterLike {
  readonly platform: "android" | "ios";
  capabilities(): Record<string, boolean>;
  readonly stationLink: {
    verifyPinnedCert(expected: string, presented: string): boolean;
  };
  readonly biometrics: {
    sealKey(key: string): Promise<void>;
    hasSealedKey(): Promise<boolean>;
    unlock(reason: string): Promise<{ ok: boolean; key?: string; error?: string }>;
    forgetKey(): Promise<void>;
  };
  readonly outbox: {
    enqueue(item: {
      text: string;
      kind?: "say" | "command" | "note";
    }): Promise<{ id: string; text: string }>;
    list(): Promise<{ id: string; text: string }[]>;
    flush(target: {
      baseUrl: string;
      bearerToken: string;
    }): Promise<{ sent: number; remaining: number }>;
  };
  readonly lifecycle: {
    scheduleBackgroundPolling(
      intervalMinutes?: number,
    ): Promise<{ scheduled: boolean; mechanism: string }>;
  };
}

interface MobileModuleLike extends Record<string, unknown> {
  createMobileRuntimeAdapter(options: {
    platform: "android" | "ios";
    bridge?: Record<string, unknown>;
    capabilities?: Record<string, boolean>;
  }): MobileRuntimeAdapterLike;
}

interface ProviderResponseLike {
  text: string;
  provider: string;
  modelId: string;
  locality: string;
  usage?: { inputTokens: number; outputTokens: number; estimatedCostUsd?: number };
  toolCalls?: { id: string; name: string; params: Record<string, unknown> }[];
}

interface ChatSessionLike {
  getChatHistory(): { type: string; text?: string; response?: unknown[] }[];
  setChatHistory(items: { type: string; text?: string; response?: unknown[] }[]): void;
  prompt(text: string, options?: Record<string, unknown>): Promise<string>;
  dispose(): void;
}

interface ProviderAdapterLike {
  readonly id: string;
  readonly locality: string;
  complete(req: Record<string, unknown>): Promise<ProviderResponseLike>;
  createSession(options: {
    taskId: string;
    modelId: string;
    systemPrompt: string;
    dataClassification?: string;
  }): ChatSessionLike;
}

interface ProvidersModuleLike extends Record<string, unknown> {
  OpenAiAdapter: new (options?: Record<string, unknown>) => ProviderAdapterLike;
  AnthropicAdapter: new (options?: Record<string, unknown>) => ProviderAdapterLike;
  GeminiAdapter: new (options?: Record<string, unknown>) => ProviderAdapterLike;
  LocalLlamaAdapter: new (
    bridge: Record<string, unknown>,
    defaultModelId?: string,
  ) => ProviderAdapterLike;
}

interface ModelRouterLike {
  registerProvider(adapter: ProviderAdapterLike): void;
  bindTask(input: {
    taskId: string;
    provider: string;
    modelId: string;
    baseUrl?: string;
    preset?: string;
  }): { taskId: string; provider: string; modelId: string };
  resolveForTask(
    taskId?: string,
    context?: Record<string, unknown>,
  ): {
    adapter: ProviderAdapterLike;
    binding: { taskId: string; provider: string; modelId: string };
    decision: { allowed: boolean; mode: string; reason: string };
    downgradedFrom?: { provider: string; modelId: string; reason: string };
  };
  dispatch(request: Record<string, unknown>): Promise<ProviderResponseLike>;
  createSessionForTask(options: {
    taskId: string;
    systemPrompt: string;
    context?: Record<string, unknown>;
  }): { session: ChatSessionLike; route: { adapter: ProviderAdapterLike } };
}

interface ModelRouterModuleLike extends Record<string, unknown> {
  ModelRouter: new (options?: Record<string, unknown>) => ModelRouterLike;
}

interface DataRoutingPolicyLike {
  getRules(): { id: string; mode: string; pathGlobs?: string[] }[];
  evaluate(input: Record<string, unknown>): {
    allowed: boolean;
    mode: string;
    reason: string;
    matchedRuleId?: string;
  };
}

interface DataRoutingModuleLike extends Record<string, unknown> {
  DataRoutingPolicy: new (options?: Record<string, unknown>) => DataRoutingPolicyLike;
}

interface HybridPipelineLike {
  run(req: Record<string, unknown>): Promise<{
    answer: string;
    usedCloud: boolean;
    provider: string;
    modelId: string;
    localSortedCount: number;
    excludedPaths: string[];
    scrubbedItemsCount: number;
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
  reason: string | null;
}

interface OfflineCoordinatorLike {
  load(): Promise<void>;
  getState(): OfflineStateLike;
  setOnline(online: boolean, reason?: string): OfflineStateLike;
  setForcedOffline(forced: boolean, reason?: string): OfflineStateLike;
  setReplayHandler(handler: (job: { id: string; kind: string }) => Promise<boolean>): void;
  checkConnectivity(): Promise<OfflineStateLike>;
  isProviderLocalityAvailable(locality: string): boolean;
  shouldSkipRemoteMcp(transport: "stdio" | "http" | "sse"): boolean;
  guardExternalWebCall(label: string): { allowed: boolean; reason?: string };
  enqueueDeferredJob(input: {
    kind: "web_request" | "cloud_sync" | "remote_mcp" | "cross_device";
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<{ id: string; idempotencyKey: string }>;
  listOutbox(): Promise<{ id: string; kind: string; idempotencyKey: string }[]>;
  replayOutbox(): Promise<{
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
// Tier 1: R1 Runtime (F1.1–F1.5) — 27 Cases
// ============================================================================

describe("R1 Runtime — Tier 1 Feature Coverage (F1.1–F1.5)", () => {
  // --------------------------------------------------------------------------
  // F1.1 — Unified Background Service (6 cases)
  // --------------------------------------------------------------------------
  describe("F1.1 Unified Background Service", () => {
    it("1. boots in-process AstraDaemon, serves health/status RPCs, and enforces 0o600 socket & token modes", async () => {
      const sb = await makeSandbox("r1-t1-f11-inproc");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      const health = await daemon.rpc<DaemonHealthLike>("health");
      expect(health.ok).toBe(true);
      expect(health.pid).toBe(process.pid);
      expect(health.safeMode).toBe(false);
      expect(health.offline?.mode).toBe("normal");

      const status = await daemon.rpc<DaemonStatusLike>("status");
      expect(status.workspaceDir).toBe(sb.workspaceDir);
      expect(status.dataDir).toBe(sb.dataDir);
      // On Windows the daemon listens on, and reports, the named pipe it names after the socket
      // path it was given (normalizeIpcSocketPath); there is no socket file, and a pipe no mode.
      expect(status.socketPath).toBe(
        daemon.address.isFile ? sb.daemonSocketPath : daemon.address.connectTo,
      );

      if (daemon.address.isFile) await assertFileMode(daemon.socketPath, 0o600);
      await assertFileMode(daemon.tokenPath, 0o600);
    });

    it("2. runs subprocess AstraDaemon (`--foreground`), attaches CLI via daemon IPC, and stops cleanly", async () => {
      const sb = await makeSandbox("r1-t1-f11-subproc");
      const daemon = await startDaemonClient(sb, { mode: "subprocess" });

      const subHealth = await daemon.rpc<DaemonHealthLike>("health");
      expect(subHealth.ok).toBe(true);
      expect(subHealth.pid).not.toBe(process.pid);

      const cliHealth = await spawnAstraCli(sb, ["health", "--json"]);
      expect(cliHealth.exitCode).toBe(0);
      expect(cliHealth.json<{ via: string; ok: boolean; pid: number }>()).toMatchObject({
        via: "daemon",
        ok: true,
        pid: subHealth.pid,
      });

      const cliStatus = await spawnAstraCli(sb, ["status", "--json"]);
      expect(cliStatus.exitCode).toBe(0);
      expect(cliStatus.json<{ via: string; workspaceDir: string }>()).toMatchObject({
        via: "daemon",
        workspaceDir: sb.workspaceDir,
      });

      const stopCli = await spawnAstraCli(sb, ["daemon", "stop"]);
      expect(stopCli.exitCode).toBe(0);
      expect(stopCli.stdout).toContain("shutdown requested");

      // Wait briefly for the subprocess to finish closing its socket before checking `daemon status`.
      let stoppedObserved = false;
      for (let i = 0; i < 30; i += 1) {
        const check = await spawnAstraCli(sb, ["daemon", "status", "--json"]);
        if (check.exitCode === 1 && check.json<{ running: boolean }>().running === false) {
          stoppedObserved = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(stoppedObserved).toBe(true);
    });

    it("3. auto-falls back CLI `health` and `status` to standalone AstraDaemon when no daemon is running", async () => {
      const sb = await makeSandbox("r1-t1-f11-standalone");

      const healthRes = await spawnAstraCli(sb, ["health", "--json"]);
      expect(healthRes.exitCode).toBe(0);
      expect(healthRes.json<{ via: string; ok: boolean }>()).toMatchObject({
        via: "standalone",
        ok: true,
      });

      const statusRes = await spawnAstraCli(sb, ["status", "--json"]);
      expect(statusRes.exitCode).toBe(0);
      expect(
        statusRes.json<{ via: string; dataDir: string; workspaceDir: string }>(),
      ).toMatchObject({
        via: "standalone",
        dataDir: sb.dataDir,
        workspaceDir: sb.workspaceDir,
      });
    });

    it("4. starts subsystems in registration order, routes namespaced RPCs, and stops in reverse order", async () => {
      const sb = await makeSandbox("r1-t1-f11-subsystems");
      const runtimeMod = await probeContractTarget<DaemonRuntimeModuleLike>("daemonRuntime");
      const ipcMod = await probeContractTarget<DaemonIpcModuleLike>("daemonIpcServer");

      const events: string[] = [];
      let daemon!: AstraDaemonLike;
      await sb.scopedProcessEnv(async () => {
        daemon = new runtimeMod.AstraDaemon({
          dataDirOverride: sb.dataDir,
          socketPath: sb.daemonSocketPath,
          tokenFile: sb.daemonTokenPath,
          startIpcServer: true,
          skipBackgroundTimers: true,
        });
        sb.onDispose(async () => {
          await daemon.stop();
        });

        daemon.registerSubsystem("s1", {
          start: () => {
            events.push("start:s1");
          },
          stop: () => {
            events.push("stop:s1");
          },
          rpcHandlers: {
            echo: (params) => ({ echoed: params["msg"] ?? null }),
          },
        });
        daemon.registerSubsystem("s2", {
          start: () => {
            events.push("start:s2");
          },
          stop: () => {
            events.push("stop:s2");
          },
        });

        await daemon.start();
      });

      expect(events).toEqual(["start:s1", "start:s2"]);

      const client = new ipcMod.DaemonIpcClient({
        socketPath: sb.daemonSocketPath,
        tokenFile: sb.daemonTokenPath,
      });
      sb.onDispose(async () => {
        await client.close();
      });
      const echoRes = await client.call<{ echoed: string }>("s1.echo", { msg: "hello-sub" });
      expect(echoRes.echoed).toBe("hello-sub");

      const health = await daemon.health();
      expect(health.subsystems["s1"]?.ok).toBe(true);
      expect(health.subsystems["s2"]?.ok).toBe(true);

      await daemon.stop();
      expect(events).toEqual(["start:s1", "start:s2", "stop:s2", "stop:s1"]);
    });

    it("5. generates OS service unit descriptors via CLI for linux, darwin, and win32", async () => {
      const sb = await makeSandbox("r1-t1-f11-units");

      const linuxRes = await spawnAstraCli(sb, [
        "daemon",
        "unit",
        "print",
        "--platform",
        "linux",
        "--json",
      ]);
      expect(linuxRes.exitCode).toBe(0);
      const linuxUnit = linuxRes.json<{ unitName: string; content: string }>();
      expect(linuxUnit.unitName).toBe("astranavi-daemon.service");
      expect(linuxUnit.content).toContain("--foreground");
      expect(linuxUnit.content).toContain("ExecStart=");

      const darwinRes = await spawnAstraCli(sb, [
        "daemon",
        "unit",
        "print",
        "--platform",
        "darwin",
        "--json",
      ]);
      expect(darwinRes.exitCode).toBe(0);
      const darwinUnit = darwinRes.json<{ unitName: string; content: string }>();
      expect(darwinUnit.unitName).toBe("app.astranavi.daemon");
      expect(darwinUnit.content).toContain("<string>--foreground</string>");

      const winRes = await spawnAstraCli(sb, [
        "daemon",
        "unit",
        "print",
        "--platform",
        "win32",
        "--json",
      ]);
      expect(winRes.exitCode).toBe(0);
      const winUnit = winRes.json<{ unitName: string; content: string }>();
      expect(winUnit.unitName).toBe("AstraNaviDaemon");
      expect(winUnit.content).toContain("--foreground");
      expect(winUnit.content).toContain("<Task");
    });

    it("6. installs and uninstalls service unit files inside sandboxed HOME", async () => {
      const sb = await makeSandbox("r1-t1-f11-install");
      const unitsMod = await probeContractTarget<ServiceUnitsModuleLike>("daemonServiceUnits");
      const targetPath = join(sb.homeDir, ".config", "systemd", "user", "astranavi-daemon.service");

      const installed = await unitsMod.installServiceUnit({
        platform: "linux",
        homeDir: sb.homeDir,
        dataDir: sb.dataDir,
        targetPathOverride: targetPath,
        runSystemCommands: false,
      });
      expect(installed.installed).toBe(true);
      expect(installed.systemCommandRan).toBe(false);
      const written = await readFile(targetPath, "utf8");
      expect(written).toContain("ExecStart=");
      expect(written).toContain("--foreground");

      const removed = await unitsMod.uninstallServiceUnit({
        platform: "linux",
        homeDir: sb.homeDir,
        dataDir: sb.dataDir,
        targetPathOverride: targetPath,
        runSystemCommands: false,
      });
      expect(removed.removed).toBe(true);
      await expect(stat(targetPath)).rejects.toThrow();
    });
  });

  // --------------------------------------------------------------------------
  // F1.2 — Linux X11/Wayland & Cross-Platform Parity (5 cases)
  // --------------------------------------------------------------------------
  describe("F1.2 Linux X11/Wayland & Cross-Platform Parity", () => {
    it("7. creates distinct platform adapters for linux, win32, and darwin and disposes LinuxPlatformAdapter cleanly", async () => {
      const sb = await makeSandbox("r1-t1-f12-factory");
      const factoryMod = await probeContractTarget<PlatformAdapterModuleLike>("platformAdapter");
      const linuxMod = await probeContractTarget<LinuxPlatformModuleLike>("linuxPlatform");

      const linux = factoryMod.createPlatformAdapter({
        platform: "linux",
        scriptDir: sb.tmpDir,
      });
      const win = factoryMod.createPlatformAdapter({
        platform: "win32",
        scriptDir: sb.tmpDir,
      });
      const mac = factoryMod.createPlatformAdapter({
        platform: "darwin",
        scriptDir: sb.tmpDir,
      });

      expect(linux.platform).toBe("linux");
      expect(win.platform).toBe("win32");
      expect(mac.platform).toBe("darwin");

      const directLinux = new linuxMod.LinuxPlatformAdapter({ scriptDir: sb.tmpDir });
      sb.onDispose(async () => {
        await directLinux.rest?.();
        directLinux.dispose?.();
      });
      await directLinux.rest?.();
      directLinux.dispose?.();
      await linux.rest?.();
      linux.dispose?.();
    });

    it("8. probes live host XdgDesktopPortalAdapter and formats summarizeXdgPortalCapabilities", async () => {
      await makeSandbox("r1-t1-f12-portal-live");
      const portalMod = await probeContractTarget<XdgPortalModuleLike>("xdgPortal");

      const adapter = new portalMod.XdgDesktopPortalAdapter();
      const caps = await adapter.probe();

      expect(typeof caps.portalDaemonAvailable).toBe("boolean");
      expect(typeof caps.compositor).toBe("string");
      expect(typeof caps.screenCast.available).toBe("boolean");
      expect(typeof caps.globalShortcuts.available).toBe("boolean");
      expect(typeof caps.remoteDesktop.available).toBe("boolean");
      expect(Array.isArray(caps.notices)).toBe(true);

      const summary = portalMod.summarizeXdgPortalCapabilities(caps);
      expect(summary).toContain(`Wayland portal (${caps.compositor}):`);
    });

    it("9. queries live Hands.abilities() via hands.py and verifies selectLinuxHandsBackend routing", async () => {
      const sb = await makeSandbox("r1-t1-f12-hands");
      const handsMod = await probeTargetModule<HandsModuleLike>("src/core/hands.ts", "Hands", [
        "Hands",
        "selectLinuxHandsBackend",
      ]);

      expect(
        handsMod.selectLinuxHandsBackend({
          hasPython: true,
          hasScript: true,
          nativeBin: "/tmp/linux-hands",
          hasXdotool: true,
          hasWtype: false,
        }),
      ).toBe("python");

      expect(
        handsMod.selectLinuxHandsBackend({
          hasPython: true,
          hasScript: true,
          nativeBin: "/tmp/linux-hands",
          hasXdotool: true,
          hasWtype: false,
          preferNative: true,
        }),
      ).toBe("native");

      expect(
        handsMod.selectLinuxHandsBackend({
          hasPython: true,
          hasScript: true,
          nativeBin: "/tmp/linux-hands",
          hasXdotool: true,
          hasWtype: false,
          forcePython: true,
          preferNative: true,
        }),
      ).toBe("python");

      const hands = new handsMod.Hands({
        script: join(REPO_ROOT, "hands", "hands.py"),
      });
      sb.onDispose(async () => {
        await hands.dispose();
      });

      if (process.platform === "win32") {
        // hands.py is the Linux helper and cannot load on Windows; there her hands go through
        // the Windows adapter, and without it nothing is started and she is told why.
        await expect(hands.abilities()).rejects.toThrow(/Windows adapter; hands\.py is for Linux/);
        return;
      }
      const abilities = await hands.abilities();
      expect(typeof abilities.controls).toBe("boolean");
      expect(typeof abilities.controlsProblem).toBe("string");
      expect(typeof abilities.input).toBe("boolean");
      await hands.rest();
    });

    it("10. detects Linux compositors and parses X11/Hyprland/Sway layouts and PipeWire audio streams", async () => {
      const sb = await makeSandbox("r1-t1-f12-desktop-matrix");
      const desktopMod = await probeTargetModule<DesktopModuleLike>(
        "src/core/desktop.ts",
        "Desktop",
        ["detectLinuxWindowBackend", "desktopLayout", "windowAt", "actOnWindow"],
      );
      const linuxMod = await probeContractTarget<LinuxPlatformModuleLike>("linuxPlatform");

      expect(desktopMod.detectLinuxWindowBackend({ HYPRLAND_INSTANCE_SIGNATURE: "sig1" })).toBe(
        "hyprland",
      );
      expect(desktopMod.detectLinuxWindowBackend({ SWAYSOCK: "/run/sway.sock" })).toBe("sway");
      expect(desktopMod.detectLinuxWindowBackend({ XDG_CURRENT_DESKTOP: "KDE" })).toBe("kwin");
      expect(desktopMod.detectLinuxWindowBackend({ XDG_SESSION_TYPE: "x11", DISPLAY: ":0" })).toBe(
        "x11",
      );
      expect(
        desktopMod.detectLinuxWindowBackend({
          XDG_CURRENT_DESKTOP: "GNOME",
          XDG_SESSION_TYPE: "wayland",
          WAYLAND_DISPLAY: "wayland-0",
        }),
      ).toBe("wayland-atspi");

      // X11 EWMH layout + windowAt + actOnWindow
      const x11Commands: string[] = [];
      const x11Runner = async (program: string, args: readonly string[]): Promise<string> => {
        x11Commands.push(`${program} ${args.join(" ")}`);
        if (program === "xprop" && args[0] === "-root") {
          return [
            "_NET_DESKTOP_GEOMETRY(CARDINAL) = 2560, 1440",
            "_NET_ACTIVE_WINDOW(WINDOW): window id # 0x200001",
            "_NET_CLIENT_LIST_STACKING(WINDOW): window id # 0x200001",
          ].join("\n");
        }
        if (program === "python3") {
          return JSON.stringify({ "0x200001": { x: 100, y: 80, width: 1000, height: 700 } });
        }
        if (program === "xprop" && args[0] === "-id") {
          return [
            '_NET_WM_NAME(UTF8_STRING) = "Editor"',
            'WM_CLASS(STRING) = "code", "Code"',
            "_NET_WM_PID(CARDINAL) = 4242",
          ].join("\n");
        }
        if (program === "wmctrl") return "";
        throw new Error(`Unexpected command ${program}`);
      };

      const x11Env = { XDG_SESSION_TYPE: "x11", DISPLAY: ":0" };
      const x11Layout = await desktopMod.desktopLayout(sb.tmpDir, {
        env: x11Env,
        runner: x11Runner,
      });
      expect(x11Layout.width).toBe(2560);
      expect(x11Layout.windows[0]).toMatchObject({
        id: "0x200001",
        app: "Code",
        title: "Editor",
        active: true,
      });

      const x11Hit = await desktopMod.windowAt(sb.tmpDir, 200, 200, {
        env: x11Env,
        runner: x11Runner,
      });
      expect(x11Hit).toEqual({ id: "0x200001", app: "Code", title: "Editor" });
      expect(
        await desktopMod.actOnWindow(sb.tmpDir, "0x200001", "focus", {
          env: x11Env,
          runner: x11Runner,
        }),
      ).toBe(true);
      expect(x11Commands.some((c) => c.startsWith("wmctrl -i -a 0x200001"))).toBe(true);

      // Hyprland layout + actOnWindow
      const hyprEnv = { HYPRLAND_INSTANCE_SIGNATURE: "h1" };
      const hyprRunner = async (program: string, args: readonly string[]): Promise<string> => {
        if (program === "hyprctl" && args[1] === "clients") {
          return JSON.stringify([
            {
              address: "0xabc123",
              at: [10, 20],
              size: [800, 600],
              class: "Alacritty",
              title: "Shell",
              pid: 5150,
              focusHistoryID: 0,
            },
          ]);
        }
        if (program === "hyprctl" && args[1] === "monitors") {
          return JSON.stringify([{ x: 0, y: 0, width: 1920, height: 1080 }]);
        }
        if (program === "hyprctl" && args[1] === "activewindow") {
          return JSON.stringify({ address: "0xabc123" });
        }
        if (program === "hyprctl" && args[0] === "dispatch") return "ok";
        return "";
      };
      const hyprLayout = await desktopMod.desktopLayout(sb.tmpDir, {
        env: hyprEnv,
        runner: hyprRunner,
      });
      expect(hyprLayout.windows[0]?.app).toBe("Alacritty");
      expect(
        await desktopMod.actOnWindow(sb.tmpDir, "0xabc123", "focus", {
          env: hyprEnv,
          runner: hyprRunner,
        }),
      ).toBe(true);

      // Sway layout + actOnWindow
      const swayEnv = { SWAYSOCK: "/tmp/sway.sock" };
      const swayRunner = async (program: string, args: readonly string[]): Promise<string> => {
        if (program === "swaymsg" && args[1] === "get_tree") {
          return JSON.stringify({
            type: "root",
            nodes: [
              {
                type: "con",
                id: 77,
                pid: 9001,
                name: "Terminal",
                app_id: "foot",
                focused: true,
                visible: true,
                rect: { x: 0, y: 0, width: 1280, height: 720 },
              },
            ],
          });
        }
        if (program === "swaymsg" && args[1] === "get_outputs") {
          return JSON.stringify([{ rect: { x: 0, y: 0, width: 1280, height: 720 } }]);
        }
        if (program === "swaymsg") return '[{"success":true}]';
        return "";
      };
      const swayLayout = await desktopMod.desktopLayout(sb.tmpDir, {
        env: swayEnv,
        runner: swayRunner,
      });
      expect(swayLayout.windows[0]).toMatchObject({ id: "77", app: "foot", title: "Terminal" });
      expect(
        await desktopMod.actOnWindow(sb.tmpDir, "77", "focus", {
          env: swayEnv,
          runner: swayRunner,
        }),
      ).toBe(true);

      // PipeWire streams parser
      const streams = linuxMod.parsePipeWireStreams(
        JSON.stringify([
          {
            id: 41,
            info: {
              props: {
                "media.class": "Stream/Output/Audio",
                "application.name": "Firefox",
                "media.name": "Podcast",
              },
            },
          },
          {
            id: 42,
            info: {
              props: {
                "media.class": "Audio/Sink",
                "application.name": "Ignored",
              },
            },
          },
        ]),
      );
      expect(streams).toEqual([{ id: "41", app: "Firefox", mediaName: "Podcast" }]);
    });

    it("11. enforces Android & iOS MobileRuntimeAdapter parity contract (biometrics, outbox, pinning, polling)", async () => {
      await makeSandbox("r1-t1-f12-mobile");
      const mobileMod = await probeContractTarget<MobileModuleLike>("mobilePlatform");

      const flushedEntries: string[] = [];
      const android = mobileMod.createMobileRuntimeAdapter({
        platform: "android",
        capabilities: { biometrics: true, cameraBorrow: true },
        bridge: {
          sendOutboxItem: async (_target: unknown, entry: { text: string }) => {
            flushedEntries.push(entry.text);
            return true;
          },
        },
      });
      const ios = mobileMod.createMobileRuntimeAdapter({
        platform: "ios",
        capabilities: { biometrics: true, cameraBorrow: true },
      });

      expect(android.platform).toBe("android");
      expect(ios.platform).toBe("ios");
      expect(android.capabilities().offlineOutbox).toBe(true);

      // Biometric key seal / unlock / forget
      await android.biometrics.sealKey("sealed-token-xyz");
      expect(await android.biometrics.hasSealedKey()).toBe(true);
      expect(await android.biometrics.unlock("Approve command")).toEqual({
        ok: true,
        key: "sealed-token-xyz",
      });
      await android.biometrics.forgetKey();
      expect(await android.biometrics.hasSealedKey()).toBe(false);

      // Outbox enqueue / list / flush over pinned HTTPS LAN Station
      await android.outbox.enqueue({ text: "hello desktop", kind: "say" });
      expect(await android.outbox.list()).toHaveLength(1);
      const flushed = await android.outbox.flush({
        baseUrl: "https://192.168.1.50:47821",
        bearerToken: "station-bearer",
      });
      expect(flushed).toEqual({ sent: 1, remaining: 0 });
      expect(flushedEntries).toEqual(["hello desktop"]);

      // Cert pinning & background polling mechanism parity
      const sha = "a".repeat(64);
      expect(android.stationLink.verifyPinnedCert(sha, sha.toUpperCase())).toBe(true);
      expect((await android.lifecycle.scheduleBackgroundPolling(15)).mechanism).toBe(
        "job_scheduler",
      );
      expect((await ios.lifecycle.scheduleBackgroundPolling(15)).mechanism).toBe("bg_app_refresh");
    });
  });

  // --------------------------------------------------------------------------
  // F1.3 — Per-Task Model Switching (6 cases)
  // --------------------------------------------------------------------------
  describe("F1.3 Per-Task Model Switching", () => {
    it("12. dispatches per-task bindings across OpenAI, Anthropic, and Gemini loopback HTTP endpoints with proper auth headers", async () => {
      const sb = await makeSandbox("r1-t1-f13-multi-providers");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const routerMod = await probeContractTarget<ModelRouterModuleLike>("modelRouter");

      const openaiSrv = await createLoopbackOpenAiServer(sb, (_body, req) => {
        expect(req.headers["authorization"]).toBe("Bearer oa-test-key");
        return "openai-ok";
      });
      const anthropicSrv = await createLocalTestHttpServer(sb, (req, res) => {
        expect(req.headers["x-api-key"]).toBe("ant-test-key");
        expect(req.headers["anthropic-version"]).toBe("2023-06-01");
        const payload = JSON.stringify({
          content: [{ type: "text", text: "anthropic-ok" }],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
        });
        res.end(payload);
      });
      const geminiSrv = await createLocalTestHttpServer(sb, (req, res) => {
        expect(req.headers["x-goog-api-key"]).toBe("gem-test-key");
        expect(req.url).not.toContain("key=");
        const payload = JSON.stringify({
          candidates: [{ content: { parts: [{ text: "gemini-ok" }] } }],
          usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 6 },
        });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(payload)),
        });
        res.end(payload);
      });

      const router = new routerMod.ModelRouter();
      router.registerProvider(
        new providersMod.OpenAiAdapter({
          baseUrl: `${openaiSrv.baseUrl}/v1`,
          apiKey: "oa-test-key",
        }),
      );
      router.registerProvider(
        new providersMod.AnthropicAdapter({
          baseUrl: anthropicSrv.baseUrl,
          apiKey: "ant-test-key",
        }),
      );
      router.registerProvider(
        new providersMod.GeminiAdapter({
          baseUrl: geminiSrv.baseUrl,
          apiKey: "gem-test-key",
        }),
      );

      router.bindTask({ taskId: "task-a", provider: "openai", modelId: "gpt-4.1" });
      router.bindTask({ taskId: "task-b", provider: "anthropic", modelId: "claude-sonnet-4-5" });
      router.bindTask({ taskId: "task-c", provider: "gemini", modelId: "gemini-2.5-flash" });

      const resA = await router.dispatch({
        taskId: "task-a",
        messages: [{ role: "user", content: "ping a" }],
        dataClassification: "workspace",
      });
      const resB = await router.dispatch({
        taskId: "task-b",
        messages: [{ role: "user", content: "ping b" }],
        dataClassification: "workspace",
      });
      const resC = await router.dispatch({
        taskId: "task-c",
        messages: [{ role: "user", content: "ping c" }],
        dataClassification: "workspace",
      });

      expect(resA.text).toBe("openai-ok");
      expect(resB.text).toBe("anthropic-ok");
      expect(resC.text).toBe("gemini-ok");
      expect(openaiSrv.requests()).toHaveLength(1);
      expect(anthropicSrv.requests()).toHaveLength(1);
      expect(geminiSrv.requests()).toHaveLength(1);
    });

    it("13. switches models on a task while preserving shared MemoryStore and HerStore state", async () => {
      const sb = await makeSandbox("r1-t1-f13-preserve-memory");
      const runtimeMod = await probeContractTarget<DaemonRuntimeModuleLike>("daemonRuntime");
      const ipcMod = await probeContractTarget<DaemonIpcModuleLike>("daemonIpcServer");

      let daemon!: AstraDaemonLike;
      await sb.scopedProcessEnv(async () => {
        daemon = new runtimeMod.AstraDaemon({
          dataDirOverride: sb.dataDir,
          socketPath: sb.daemonSocketPath,
          tokenFile: sb.daemonTokenPath,
          startIpcServer: true,
          skipBackgroundTimers: true,
        });
        sb.onDispose(async () => {
          await daemon.stop();
        });
        await daemon.start();
      });

      const memory = daemon.getMemoryStore();
      const store = daemon.getStore();
      expect(memory).not.toBeNull();
      expect(store?.isOpen).toBe(true);

      await memory?.save({
        kind: "fact",
        text: "Project codename is Orion-77.",
        provenanceClass: "owner_direct",
        source: "explicit",
      });

      const client = new ipcMod.DaemonIpcClient({
        socketPath: sb.daemonSocketPath,
        tokenFile: sb.daemonTokenPath,
      });
      sb.onDispose(async () => {
        await client.close();
      });

      await client.call("model.bindTask", {
        taskId: "task-1",
        provider: "openai",
        modelId: "gpt-4.1",
      });
      let list1 = await client.call<{
        bindings: { taskId: string; provider: string; modelId: string }[];
      }>("model.list");
      expect(list1.bindings.find((b) => b.taskId === "task-1")).toMatchObject({
        provider: "openai",
        modelId: "gpt-4.1",
      });

      await client.call("model.bindTask", {
        taskId: "task-1",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      });
      await client.call("model.bindTask", {
        taskId: "task-1",
        provider: "local-llama",
        modelId: "auto",
      });

      list1 = await client.call<{
        bindings: { taskId: string; provider: string; modelId: string }[];
      }>("model.list");
      expect(list1.bindings.find((b) => b.taskId === "task-1")).toMatchObject({
        provider: "local-llama",
        modelId: "auto",
      });

      const hits = memory?.search("Orion-77", 5) ?? [];
      expect(hits).toHaveLength(1);
      expect(hits[0]?.text).toContain("Orion-77");
      expect((await daemon.status()).memoryCount).toBe(1);
    });

    it("14. persists CLI `models bind` across daemon restart and removes binding on `models unbind`", async () => {
      const sb = await makeSandbox("r1-t1-f13-cli-persist");

      const bindRes = await spawnAstraCli(sb, [
        "models",
        "bind",
        "research-task",
        "anthropic:claude-opus-4-5",
        "--json",
      ]);
      expect(bindRes.exitCode).toBe(0);

      const daemon = await startDaemonClient(sb, { mode: "in-process" });
      const listRes = await spawnAstraCli(sb, ["models", "list", "--json"]);
      expect(listRes.exitCode).toBe(0);
      const catalog = listRes.json<{
        bindings: { taskId: string; provider: string; modelId: string }[];
      }>();
      expect(catalog.bindings.find((b) => b.taskId === "research-task")).toMatchObject({
        provider: "anthropic",
        modelId: "claude-opus-4-5",
      });

      const unbindRes = await spawnAstraCli(sb, ["models", "unbind", "research-task", "--json"]);
      expect(unbindRes.exitCode).toBe(0);
      expect(unbindRes.json<{ removed: boolean }>().removed).toBe(true);

      const afterCatalog = await daemon.rpc<{
        bindings: { taskId: string }[];
      }>("model.list");
      expect(afterCatalog.bindings.some((b) => b.taskId === "research-task")).toBe(false);
    });

    it("15. routes distinct scoped OpenAI-compatible baseUrls/presets per task", async () => {
      const sb = await makeSandbox("r1-t1-f13-scoped");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const routerMod = await probeContractTarget<ModelRouterModuleLike>("modelRouter");

      const ollamaSrv = await createLoopbackOpenAiServer(sb, () => "from-ollama");
      const lmStudioSrv = await createLoopbackOpenAiServer(sb, () => "from-lmstudio");

      const router = new routerMod.ModelRouter();
      router.registerProvider(
        new providersMod.OpenAiAdapter({
          baseUrl: `${ollamaSrv.baseUrl}/v1`,
          model: "default-m",
        }),
      );

      router.bindTask({
        taskId: "t-ollama",
        provider: "openai",
        modelId: "qwen3.5:9b",
        baseUrl: `${ollamaSrv.baseUrl}/v1`,
        preset: "ollama",
      });
      router.bindTask({
        taskId: "t-lmstudio",
        provider: "openai",
        modelId: "qwen3.5-9b-instruct",
        baseUrl: `${lmStudioSrv.baseUrl}/v1`,
        preset: "lm-studio",
      });

      const r1 = await router.dispatch({
        taskId: "t-ollama",
        messages: [{ role: "user", content: "hi" }],
        dataClassification: "workspace",
      });
      const r2 = await router.dispatch({
        taskId: "t-lmstudio",
        messages: [{ role: "user", content: "hi" }],
        dataClassification: "workspace",
      });

      expect(r1.text).toBe("from-ollama");
      expect(r2.text).toBe("from-lmstudio");
      expect(ollamaSrv.requests()).toHaveLength(1);
      expect(lmStudioSrv.requests()).toHaveLength(1);
    });

    it("16. decodes SSE streaming chunks, tool calls, and CLOUD_MODEL_CATALOG cost estimates on Anthropic and Gemini", async () => {
      const sb = await makeSandbox("r1-t1-f13-sse-tools");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");

      const antSrv = await createLocalTestHttpServer(sb, (_req, res) => {
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(
          `data: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1000 } } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hello " } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Anthropic" } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "lookup_doc" } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"id":"d1"}' } })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 500 } })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
      });

      const gemSrv = await createLocalTestHttpServer(sb, (req, res) => {
        expect(req.url).toContain("alt=sse");
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Hi " }] } }],
            usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 100 },
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "Gemini" },
                    { functionCall: { name: "lookup_doc", args: { id: "g1" } } },
                  ],
                },
              },
            ],
            usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 500 },
          })}\n\n`,
        );
        res.end();
      });

      const ant = new providersMod.AnthropicAdapter({
        baseUrl: antSrv.baseUrl,
        apiKey: "ant-sse-key",
        model: "claude-sonnet-4-5",
      });
      const antChunks: string[] = [];
      const antRes = await ant.complete({
        taskId: "sse-ant",
        modelId: "claude-sonnet-4-5",
        messages: [{ role: "user", content: "stream" }],
        dataClassification: "workspace",
        onTextChunk: (d: string) => antChunks.push(d),
      });
      expect(antChunks).toEqual(["Hello ", "Anthropic"]);
      expect(antRes.text).toBe("Hello Anthropic");
      expect(antRes.toolCalls?.[0]).toEqual({
        id: "toolu_1",
        name: "lookup_doc",
        params: { id: "d1" },
      });
      expect(antRes.usage?.estimatedCostUsd).toBeGreaterThan(0);

      const gem = new providersMod.GeminiAdapter({
        baseUrl: gemSrv.baseUrl,
        apiKey: "gem-sse-key",
        model: "gemini-2.5-flash",
      });
      const gemChunks: string[] = [];
      const gemRes = await gem.complete({
        taskId: "sse-gem",
        modelId: "gemini-2.5-flash",
        messages: [{ role: "user", content: "stream" }],
        dataClassification: "workspace",
        onTextChunk: (d: string) => gemChunks.push(d),
      });
      expect(gemChunks).toEqual(["Hi ", "Gemini"]);
      expect(gemRes.text).toBe("Hi Gemini");
      expect(gemRes.toolCalls?.[0]?.name).toBe("lookup_doc");
      expect(gemRes.toolCalls?.[0]?.params).toEqual({ id: "g1" });
      expect(gemRes.usage?.estimatedCostUsd).toBeGreaterThan(0);
    });

    it("17. preserves LocalLlamaAdapter session history across createSessionForTask turns", async () => {
      await makeSandbox("r1-t1-f13-local-llama");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const routerMod = await probeContractTarget<ModelRouterModuleLike>("modelRouter");

      const bridge = {
        async createNativeSession(systemPrompt: string): Promise<ChatSessionLike> {
          let history: { type: string; text?: string; response?: unknown[] }[] = [
            { type: "system", text: systemPrompt },
          ];
          return {
            getChatHistory: () => [...history],
            setChatHistory: (items) => {
              history = [...items];
            },
            prompt: async (text: string) => {
              const reply = `local-reply:${text}`;
              history.push({ type: "user", text }, { type: "model", response: [reply] });
              return reply;
            },
            dispose: () => undefined,
          };
        },
        sideQuestion: async (_inst: string, text: string) => `side:${text}`,
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Qwen3.5-9B",
        getContextWindow: () => 32_768,
      };

      const router = new routerMod.ModelRouter();
      router.registerProvider(new providersMod.LocalLlamaAdapter(bridge, "qwen3.5-9b"));
      router.bindTask({ taskId: "local-chat", provider: "local-llama", modelId: "qwen3.5-9b" });

      const { session } = router.createSessionForTask({
        taskId: "local-chat",
        systemPrompt: "You are concise.",
      });
      session.setChatHistory([
        { type: "system", text: "You are concise." },
        { type: "user", text: "Remember alpha." },
        { type: "model", response: ["Noted alpha."] },
      ]);
      const reply = await session.prompt("What did I say?");
      expect(reply).toBe("local-reply:What did I say?");
      const history = session.getChatHistory();
      expect(history.some((h) => h.type === "user" && h.text === "Remember alpha.")).toBe(true);
      expect(history.some((h) => h.type === "user" && h.text === "What did I say?")).toBe(true);
      session.dispose();
    });
  });

  // --------------------------------------------------------------------------
  // F1.4 — Local-vs-Cloud Data-Kind Routing (5 cases)
  // --------------------------------------------------------------------------
  describe("F1.4 Local-vs-Cloud Data-Kind Routing", () => {
    it("18. locks ~/finance/** and finance dataKind strictly to local-only execution", async () => {
      const sb = await makeSandbox("r1-t1-f14-finance");
      const policyMod = await probeContractTarget<DataRoutingModuleLike>("dataRoutingPolicy");

      const policy = new policyMod.DataRoutingPolicy({
        home: sb.homeDir,
        workspace: sb.workspaceDir,
      });

      for (const input of [
        { paths: ["~/finance/taxes-2025.csv"] },
        { paths: [join(sb.homeDir, "finance", "budget.xlsx")] },
        { dataKinds: ["finance"] },
      ]) {
        expect(policy.evaluate({ ...input, targetLocality: "local-gguf" }).allowed).toBe(true);
        expect(policy.evaluate({ ...input, targetLocality: "local-loopback" }).allowed).toBe(true);

        const lan = policy.evaluate({ ...input, targetLocality: "private-lan" });
        expect(lan.allowed).toBe(false);
        expect(lan.mode).toBe("local-only");

        const remote = policy.evaluate({ ...input, targetLocality: "remote-internet" });
        expect(remote.allowed).toBe(false);
        expect(remote.mode).toBe("local-only");
      }
    });

    it("19. persists CLI `routing lock-local` and `routing allow` rules in config.json", async () => {
      const sb = await makeSandbox("r1-t1-f14-cli-routing");

      const lockRes = await spawnAstraCli(sb, ["routing", "lock-local", "~/medical/**", "--json"]);
      expect(lockRes.exitCode).toBe(0);

      const allowRes = await spawnAstraCli(sb, [
        "routing",
        "allow",
        "~/notes/**",
        "cloud-redacted",
        "--json",
      ]);
      expect(allowRes.exitCode).toBe(0);

      const getRes = await spawnAstraCli(sb, ["routing", "get", "--json"]);
      expect(getRes.exitCode).toBe(0);
      const { rules } = getRes.json<{
        rules: { mode: string; pathGlobs?: string[] }[];
      }>();
      expect(
        rules.some((r) => r.mode === "local-only" && r.pathGlobs?.includes("~/medical/**")),
      ).toBe(true);
      expect(
        rules.some((r) => r.mode === "cloud-redacted" && r.pathGlobs?.includes("~/notes/**")),
      ).toBe(true);

      const persistedConfig = (await sealedConfigJsonOnDisk(sb.dataDir)) as {
        routing?: { rules?: { pathGlobs?: string[] }[] };
      };
      expect(
        persistedConfig.routing?.rules?.some((r) => r.pathGlobs?.includes("~/medical/**")),
      ).toBe(true);
    });

    it("20. HybridPipeline sorts locally, drops ~/finance items, and scrubs PII/secrets/paths before cloud reasoning", async () => {
      const sb = await makeSandbox("r1-t1-f14-hybrid-scrub");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const policyMod = await probeContractTarget<DataRoutingModuleLike>("dataRoutingPolicy");
      const hybridMod = await probeContractTarget<HybridPipelineModuleLike>("hybridPipeline");

      const secretApiKey = "sk-live-abcdef1234567890abcdef12";
      const userEmail = "captain@example.org";
      const userName = "CaptainBran";
      const workspaceNote = join(sb.workspaceDir, "project", "plan.md");
      const financeCsv = join(sb.homeDir, "finance", "secret.csv");

      const cloudSrv = await createLoopbackOpenAiServer(sb, (body) => {
        assertSanitizedOutboundPayload(body);
        assertNoSecretsInOutput(JSON.stringify(body), [
          secretApiKey,
          userEmail,
          userName,
          sb.homeDir,
        ]);
        return "cloud-reasoned-ok";
      });

      const localAdapter = new providersMod.LocalLlamaAdapter({
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local-summary",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local-summary",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Local-GGUF",
        getContextWindow: () => 8192,
      });

      const cloudAdapter = new providersMod.OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "cloud-stub-key",
        model: "gpt-4.1",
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
        userName,
      });

      const res = await pipeline.run({
        taskId: "hybrid-clean",
        query: `Summarize roadmap for ${userName}`,
        items: [
          {
            id: "fin-1",
            sourceKind: "document",
            path: financeCsv,
            text: "Account balance 999999 USD in ~/finance/secret.csv",
          },
          {
            id: "ws-1",
            sourceKind: "document",
            path: workspaceNote,
            text: `Owner ${userName} (${userEmail}) at ${workspaceNote} with token ${secretApiKey} inside ${sb.homeDir}/docs`,
          },
        ],
      });

      expect(res.usedCloud).toBe(true);
      expect(res.answer).toBe("cloud-reasoned-ok");
      expect(res.excludedPaths).toContain(financeCsv);
      expect(res.scrubbedBrief).toContain("[FILE_1]");
      expect(res.scrubbedBrief).toContain("[HOME]");
      expect(res.scrubbedBrief).toContain("[USER]");
      expect(res.scrubbedBrief).toContain("[email]");
      assertSanitizedOutboundPayload(res.scrubbedBrief);
      assertNoSecretsInOutput(res.scrubbedBrief, [secretApiKey, userEmail, userName, sb.homeDir]);
      expect(cloudSrv.requests()).toHaveLength(1);
    });

    it("21. HybridPipeline downgrades entire run to local with 0 cloud HTTP calls when taskPaths touch ~/finance/**", async () => {
      const sb = await makeSandbox("r1-t1-f14-hybrid-local");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const policyMod = await probeContractTarget<DataRoutingModuleLike>("dataRoutingPolicy");
      const hybridMod = await probeContractTarget<HybridPipelineModuleLike>("hybridPipeline");

      const cloudSrv = await createLoopbackOpenAiServer(sb, () => "should-not-hit");

      const localAdapter = new providersMod.LocalLlamaAdapter({
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "local-answer",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "local-answer",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Local-GGUF",
        getContextWindow: () => 8192,
      });

      const cloudAdapter = new providersMod.OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "cloud-stub-key",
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
        taskId: "fin-task",
        query: "Analyze ledger",
        taskPaths: ["~/finance/ledger.csv"],
        items: [{ id: "1", sourceKind: "document", text: "Ledger row" }],
      });

      expect(res.usedCloud).toBe(false);
      expect(res.provider).toBe("local-llama");
      expect(res.answer).toBe("local-answer");
      assertZeroAiCalls(cloudSrv);
    });

    it("22. ModelRouter.resolveForTask auto-downgrades cloud binding to local when context touches ~/finance/**", async () => {
      const sb = await makeSandbox("r1-t1-f14-router-downgrade");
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
      router.registerProvider(new providersMod.AnthropicAdapter({ apiKey: "sk-ant-test" }));
      router.bindTask({
        taskId: "task-fin",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      });

      const route = router.resolveForTask("task-fin", {
        paths: ["~/finance/q4.csv"],
      });
      expect(route.adapter.id).toBe("local-llama");
      expect(route.downgradedFrom?.provider).toBe("anthropic");
      expect(route.downgradedFrom?.modelId).toBe("claude-sonnet-4-5");
    });
  });

  // --------------------------------------------------------------------------
  // F1.5 — Offline Reduced Mode (5 cases)
  // --------------------------------------------------------------------------
  describe("F1.5 Offline Reduced Mode", () => {
    it("23. toggles forced offline mode via CLI (`offline on` / `status` / `off`) and persists in config.json", async () => {
      const sb = await makeSandbox("r1-t1-f15-cli-toggle");
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      const onRes = await spawnAstraCli(sb, ["offline", "on", "--json"]);
      expect(onRes.exitCode).toBe(0);
      expect(onRes.json<OfflineStateLike>()).toMatchObject({
        online: false,
        mode: "offline_reduced",
        forcedOffline: true,
      });

      const statusOn = await spawnAstraCli(sb, ["offline", "status", "--json"]);
      expect(statusOn.exitCode).toBe(0);
      expect(statusOn.json<OfflineStateLike>().mode).toBe("offline_reduced");

      const cfgOn = (await sealedConfigJsonOnDisk(sb.dataDir)) as {
        offline?: { forced?: boolean };
      };
      expect(cfgOn.offline?.forced).toBe(true);

      const offRes = await spawnAstraCli(sb, ["offline", "off", "--json"]);
      expect(offRes.exitCode).toBe(0);
      expect(offRes.json<OfflineStateLike>()).toMatchObject({
        online: true,
        mode: "normal",
        forcedOffline: false,
      });

      expect((await daemon.rpc<OfflineStateLike>("offline.getState")).mode).toBe("normal");
    });

    it("24. gates provider localities, remote MCP transports, and external web calls when offline", async () => {
      await makeSandbox("r1-t1-f15-gating");
      const offlineMod = await probeContractTarget<OfflineModuleLike>("offlineCoordinator");

      const coord = new offlineMod.OfflineCoordinator();
      coord.setOnline(false, "Network disconnected");

      expect(coord.isProviderLocalityAvailable("local-gguf")).toBe(true);
      expect(coord.isProviderLocalityAvailable("local-loopback")).toBe(true);
      expect(coord.isProviderLocalityAvailable("private-lan")).toBe(false);
      expect(coord.isProviderLocalityAvailable("remote-internet")).toBe(false);

      expect(coord.shouldSkipRemoteMcp("stdio")).toBe(false);
      expect(coord.shouldSkipRemoteMcp("http")).toBe(true);
      expect(coord.shouldSkipRemoteMcp("sse")).toBe(true);

      const guard = coord.guardExternalWebCall("read_web_page");
      expect(guard.allowed).toBe(false);
      expect(guard.reason).toContain("Offline reduced mode");
    });

    it("25. degrades ModelRouter and HybridPipeline to local execution with 0 cloud requests when offline", async () => {
      const sb = await makeSandbox("r1-t1-f15-router-hybrid");
      const providersMod = await probeContractTarget<ProvidersModuleLike>("providersIndex");
      const routerMod = await probeContractTarget<ModelRouterModuleLike>("modelRouter");
      const hybridMod = await probeContractTarget<HybridPipelineModuleLike>("hybridPipeline");
      const offlineMod = await probeContractTarget<OfflineModuleLike>("offlineCoordinator");

      const cloudSrv = await createLoopbackOpenAiServer(sb, () => "should-not-run");
      const offline = new offlineMod.OfflineCoordinator({ forcedOffline: true });

      const localAdapter = new providersMod.LocalLlamaAdapter({
        createNativeSession: async () => ({
          getChatHistory: () => [],
          setChatHistory: () => undefined,
          prompt: async () => "offline-local-answer",
          dispose: () => undefined,
        }),
        sideQuestion: async () => "offline-local-answer",
        isAvailable: async () => ({ ok: true }),
        getModelLabel: () => "Local-GGUF",
        getContextWindow: () => 8192,
      });
      const remoteOpenAi = new providersMod.OpenAiAdapter({
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-offline-test",
      });

      const router = new routerMod.ModelRouter({ offlineCoordinator: offline });
      router.registerProvider(localAdapter);
      router.registerProvider(remoteOpenAi);
      router.bindTask({ taskId: "task-cloud", provider: "openai", modelId: "gpt-4.1" });

      const route = router.resolveForTask("task-cloud");
      expect(route.adapter.id).toBe("local-llama");
      expect(route.downgradedFrom?.provider).toBe("openai");

      const pipeline = new hybridMod.HybridPipeline({
        localAdapter,
        cloudAdapter: remoteOpenAi,
        offlineCoordinator: offline,
      });
      const res = await pipeline.run({
        taskId: "offline-hybrid",
        query: "Summarize local notes",
        items: [{ id: "n1", sourceKind: "document", text: "Offline note" }],
      });
      expect(res.usedCloud).toBe(false);
      expect(res.provider).toBe("local-llama");
      expect(res.answer).toBe("offline-local-answer");
      assertZeroAiCalls(cloudSrv);
    });

    it("26. persists deferred outbox with 0o600, survives restart, and replays in order on reconnect", async () => {
      const sb = await makeSandbox("r1-t1-f15-outbox-replay");
      const offlineMod = await probeContractTarget<OfflineModuleLike>("offlineCoordinator");
      const outboxFile = join(sb.dataDir, "offline-outbox.json");

      const c1 = new offlineMod.OfflineCoordinator({
        outboxFile,
        initialOnline: false,
      });
      await c1.enqueueDeferredJob({
        kind: "web_request",
        idempotencyKey: "job-1",
        payload: { url: "https://example.com/1" },
      });
      await c1.enqueueDeferredJob({
        kind: "cloud_sync",
        idempotencyKey: "job-2",
        payload: { batch: 2 },
      });
      await assertFileMode(outboxFile, 0o600);

      const replayedKeys: string[] = [];
      const c2 = new offlineMod.OfflineCoordinator({
        outboxFile,
        initialOnline: false,
        // Auto-detection is off unless asked for; this coordinator probes.
        autoDetect: true,
        probeConnectivity: async () => true,
      });
      c2.setReplayHandler(async (job) => {
        replayedKeys.push((job as unknown as { idempotencyKey: string }).idempotencyKey);
        return true;
      });
      await c2.load();
      expect((await c2.listOutbox()).length).toBe(2);

      const afterState = await c2.checkConnectivity();
      expect(afterState.online).toBe(true);
      expect(afterState.mode).toBe("normal");
      expect(afterState.queuedJobs).toBe(0);
      expect(replayedKeys).toEqual(["job-1", "job-2"]);
    });

    it("27. executes daemon `offline.replayOutbox` RPC and CLI `offline replay --json`", async () => {
      const sb = await makeSandbox("r1-t1-f15-cli-replay");
      await mkdir(sb.dataDir, { recursive: true, mode: 0o700 });
      await writeFile(
        join(sb.dataDir, "offline-outbox.json"),
        JSON.stringify([
          {
            id: "11111111-1111-4111-8111-111111111111",
            idempotencyKey: "replay-probe-1",
            kind: "web_request",
            payload: { url: "https://example.com" },
            createdAt: new Date().toISOString(),
            attempts: 0,
          },
        ]),
        { encoding: "utf8", mode: 0o600 },
      );

      const daemon = await startDaemonClient(sb, { mode: "in-process" });
      const rpcRes = await daemon.rpc<{
        replayed: number;
        failed: number;
        remaining: number;
        skippedOffline: boolean;
      }>("offline.replayOutbox");
      expect(rpcRes).toEqual({
        replayed: 0,
        failed: 0,
        remaining: 1,
        skippedOffline: false,
      });

      const cliRes = await spawnAstraCli(sb, ["offline", "replay", "--json"]);
      expect(cliRes.exitCode).toBe(0);
      expect(
        cliRes.json<{
          replayed: number;
          failed: number;
          remaining: number;
          skippedOffline: boolean;
        }>(),
      ).toEqual({
        replayed: 0,
        failed: 0,
        remaining: 1,
        skippedOffline: false,
      });
    });
  });
});

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ipcMain } from "electron";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertPathOutsideSealedDataDir,
  exportAvatarStudioAnpack,
  validateAvatarStudioAnpack,
} from "../src/core/avatarStudioExport.ts";
import { ConfigSchema, ConfigStore } from "../src/core/config.ts";
import {
  collectConfigSecrets,
  MASKED_SECRET,
  maskConfigSecrets,
  mergeConfigSecrets,
} from "../src/core/configSecrets.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import {
  WasmWorkflowRunner,
  type WasmStepExecutor,
} from "../src/core/wasmWorkflowRunner.ts";
import { createCloudCascadeHandlers } from "../src/daemon/handlers/cloudCascadeHandlers.ts";
import { restoreMaskedConfigPatch } from "../src/daemon/handlers/configRecoveryHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createSettingsController } from "../src/main/settingsIpc.ts";
import { registerAvatarStudioIpc } from "../src/main/settingsHandlers/avatarStudioIpc.ts";
import { LIVE_CONNECTORS_IPC_CHANNELS } from "../src/main/settingsHandlers/connectorsSyncIpc.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import { buildAppPageCspHeader } from "../src/main/windowSecurity.ts";
import { AVATAR_STUDIO_IPC_CHANNELS } from "../src/shared/avatarStudioIpc.ts";
import type { Rig2dManifest } from "../src/shared/rig2dSchema.ts";
import { electronBus, resetElectronBus } from "./helpers/electronStandIn.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const REPO_ROOT = resolve(import.meta.dirname, "..");
const LUAJIT_BIN = "/usr/bin/luajit";
const HAS_LUAJIT = existsSync(LUAJIT_BIN);
const CI_ENV = (process.env["CI"] ?? "").trim().toLowerCase();
const LUAJIT_REQUIRED =
  process.platform === "linux" && CI_ENV !== "" && CI_ENV !== "0" && CI_ENV !== "false";

async function importRendererMod<T>(relPath: string): Promise<T> {
  const abs = resolve(REPO_ROOT, relPath);
  return (await import(abs)) as T;
}
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("Phase 6 Unified QA Regression Suite (Blockers 1-5 & Minors 1-6)", () => {
  it("BLOCKER-1 + BLOCKER-2: synchronously kills WasmWorkflowRunner, aborts SubWorkerRunner, and notifies VaultRagIndex wipe on screen-lock, locked-boot & handsOff before async disk fsync", async () => {
    const dir = await makeTempDir("astra-p6-qa-b12-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const missions = daemon.getMissions();
    if (!missions) throw new Error("Expected MissionControl on daemon");

    // 1. Live handsOff(true): sub-worker + WASM workflow MUST abort synchronously BEFORE config.update (disk fsync).
    let subWorkerStartedResolve!: () => void;
    const subWorkerStarted = new Promise<void>((r) => {
      subWorkerStartedResolve = r;
    });
    let wfStartedResolve!: () => void;
    const wfStarted = new Promise<void>((r) => {
      wfStartedResolve = r;
    });
    const order: string[] = [];

    const subWorkerPromise = missions.runSubWorker({
      title: "qa-b2-handsoff-subworker",
      execute: async (ctx) => {
        subWorkerStartedResolve();
        await new Promise<void>((resolveWait) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              order.push("subworker-aborted");
              resolveWait();
            },
            { once: true },
          );
        });
        return "done";
      },
    });

    const wfExecutor: WasmStepExecutor = async (req) => {
      wfStartedResolve();
      return await new Promise((resolveStep) => {
        req.signal.addEventListener(
          "abort",
          () => {
            order.push("workflow-aborted");
            resolveStep({ ok: false, aborted: true, error: "aborted" });
          },
          { once: true },
        );
      });
    };
    const runner = new WasmWorkflowRunner({ executor: wfExecutor });
    const wfPromise = runner.run({
      id: "qa-b2-handsoff-wf",
      steps: [{ id: "step-1", pluginId: "p-test", action: "noop", capabilities: ["pure_compute"] }],
    });

    await Promise.all([subWorkerStarted, wfStarted]);

    const cfg = (
      daemon as unknown as { config: { update: (patch: Record<string, unknown>) => Promise<unknown> } }
    ).config;
    const origUpdate = cfg.update.bind(cfg);
    cfg.update = async (patch) => {
      order.push("config-update-fsync");
      return await origUpdate(patch);
    };

    await daemon.setHandsOff(true);
    const [swRes, wfRes] = await Promise.all([subWorkerPromise, wfPromise]);

    const idxConfig = order.indexOf("config-update-fsync");
    expect(idxConfig).toBeGreaterThan(-1);
    expect(order.indexOf("workflow-aborted")).toBeGreaterThan(-1);
    expect(order.indexOf("workflow-aborted")).toBeLessThan(idxConfig);
    expect(order.indexOf("subworker-aborted")).toBeGreaterThan(-1);
    expect(order.indexOf("subworker-aborted")).toBeLessThan(idxConfig);
    expect(swRes.status).toBe("aborted");
    expect(wfRes.status).toBe("aborted");

    // Reset handsOff=false to verify BLOCKER-1 synchronous screen-lock / vault-lock kill-switch
    await daemon.setHandsOff(false);
    let lockSwStartedResolve!: () => void;
    const lockSwStarted = new Promise<void>((r) => {
      lockSwStartedResolve = r;
    });
    let lockWfStartedResolve!: () => void;
    const lockWfStarted = new Promise<void>((r) => {
      lockWfStartedResolve = r;
    });
    const lockEvents: string[] = [];

    const lockSwPromise = missions.runSubWorker({
      title: "qa-b1-lock-subworker",
      execute: async (ctx) => {
        lockSwStartedResolve();
        await new Promise<void>((resolveWait) => {
          ctx.signal.addEventListener(
            "abort",
            () => {
              lockEvents.push("lock-subworker-aborted");
              resolveWait();
            },
            { once: true },
          );
        });
        return "done";
      },
    });
    const lockWfRunner = new WasmWorkflowRunner({
      executor: async (req) => {
        lockWfStartedResolve();
        return await new Promise((resolveStep) => {
          req.signal.addEventListener(
            "abort",
            () => {
              lockEvents.push("lock-wf-aborted");
              resolveStep({ ok: false, aborted: true, error: "screen-lock" });
            },
            { once: true },
          );
        });
      },
    });
    const lockWfPromise = lockWfRunner.run({
      id: "qa-b1-lock-wf",
      steps: [{ id: "step-1", pluginId: "p-test", action: "noop", capabilities: ["pure_compute"] }],
    });
    await Promise.all([lockSwStarted, lockWfStarted]);

    daemon.setP6Locked(true);
    const [lockSwRes, lockWfRes] = await Promise.all([lockSwPromise, lockWfPromise]);
    expect(lockEvents).toContain("lock-subworker-aborted");
    expect(lockEvents).toContain("lock-wf-aborted");
    expect(lockSwRes.status).toBe("aborted");
    expect(lockWfRes.status).toBe("aborted");

    // Static main-process wiring audit: onPowerSleepOrLock, locked-boot catch & setHandsOff
    const mainSrc = await readFile(join(REPO_ROOT, "src/main/index.ts"), "utf8");
    const settingsIpcSrc = await readFile(join(REPO_ROOT, "src/main/settingsIpc.ts"), "utf8");

    expect(settingsIpcSrc).toContain("notifyHandsOff(active: boolean): void;");
    expect(settingsIpcSrc).toContain("notifyVaultLocked(locked: boolean): void;");

    const lockFnStart = mainSrc.indexOf("const onPowerSleepOrLock =");
    const lockFnSlice = mainSrc.slice(lockFnStart, lockFnStart + 900);
    expect(lockFnSlice).toContain('killActiveWorkflows("screen-lock")');
    expect(lockFnSlice).toContain("settings.notifyVaultLocked(true)");
    expect(lockFnSlice).toContain("daemon?.getMissions()?.handleVaultLock()");
    expect(lockFnSlice).toContain("daemon?.setP6Locked(true)");

    const bootLockIdx = mainSrc.indexOf("if (error instanceof KeyUnavailableError)");
    const bootLockSlice = mainSrc.slice(bootLockIdx, bootLockIdx + 400);
    expect(bootLockSlice).toContain("settings.notifyVaultLocked(true)");

    const handsOffIdx = mainSrc.indexOf("async function setHandsOff(off: boolean)");
    const handsOffSlice = mainSrc.slice(handsOffIdx, handsOffIdx + 1100);
    const idxNotify = handsOffSlice.indexOf("settings.notifyHandsOff(off)");
    const idxKillSync = handsOffSlice.indexOf("daemon?.killSyncHandsOff(off)");
    const idxCfgUpdate = handsOffSlice.indexOf("await config.update({ handsOff: off })");
    expect(idxNotify).toBeGreaterThan(-1);
    expect(idxKillSync).toBeGreaterThan(-1);
    expect(idxNotify).toBeLessThan(idxCfgUpdate);
    expect(idxKillSync).toBeLessThan(idxCfgUpdate);
  });

  it("BLOCKER-3: AstraDaemon constructs MissionControl with live getSafetyState, resourceGovernor & upward onSubWorkerTaint latch into Brain", async () => {
    const dir = await makeTempDir("astra-p6-qa-b3-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const missions = daemon.getMissions();
    const brain = daemon.getBrain();
    if (!missions || !brain) throw new Error("Expected MissionControl and Brain on daemon");

    // 1. Upward taint from a read-only sub-worker latches Brain's live taint/grant context
    expect(brain.getContextTaintState().readOutsideText).toBe(false);
    const taintRes = await missions.runSubWorker({
      title: "qa-b3-untrusted-read",
      initialTaint: { readOutsideText: true, vaultRagTaint: true },
      execute: async () => "summary",
    });
    expect(taintRes.status).toBe("succeeded");
    expect(taintRes.taint.tainted).toBe(true);
    expect(brain.getContextTaintState().readOutsideText).toBe(true);

    // 2. Live getSafetyState blocks new sub-workers when handsOff or locked is active
    await daemon.setHandsOff(true);
    const refusedHandsOff = await missions.runSubWorker({
      title: "qa-b3-refused-handsoff",
      execute: async () => "should-not-run",
    });
    expect(refusedHandsOff.status).toBe("aborted");
    expect(refusedHandsOff.error ?? refusedHandsOff.abortReason ?? "").toMatch(/handsOff/i);

    await daemon.setHandsOff(false);
    daemon.setP6Locked(true);
    const refusedLocked = await missions.runSubWorker({
      title: "qa-b3-refused-locked",
      execute: async () => "should-not-run",
    });
    expect(refusedLocked.status).toBe("aborted");
    expect(refusedLocked.error ?? refusedLocked.abortReason ?? "").toMatch(/vault-locked/i);
  });

  it("BLOCKER-4: Avatar Studio inspectSource, validateAnpack, symlink-into-dataDir, and 3D sourceModelPath ALL refuse sealed dataDir without leaking filenames/keys", async () => {
    const root = await makeTempDir("astra-p6-qa-b4-");
    const sealedDataDir = join(root, "sealed-data");
    const outsideDir = join(root, "outside");
    const exportOutDir = join(outsideDir, "exported-3d-anpack");
    await mkdir(sealedDataDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const canarySecretName = "canary-sealed-key-774411.json";
    const canaryProbeFile = join(sealedDataDir, "probe.json");
    const canaryGlbFile = join(sealedDataDir, "canary-secret.glb");
    await writeFile(
      canaryProbeFile,
      JSON.stringify({ secret: "TOP_SECRET_DATA_DIR_CANARY_999" }),
      "utf8",
    );
    await writeFile(join(sealedDataDir, canarySecretName), "SEALED_CANARY_KEY_BYTES", "utf8");
    await writeFile(canaryGlbFile, Buffer.from("glTF\x02\x00\x00\x00fake-secret-glb"), "binary");

    // Symlinks outside dataDir pointing into sealedDataDir
    const symlinkFileToDataDir = join(outsideDir, "link-to-probe.json");
    const symlinkDirToDataDir = join(outsideDir, "link-to-datadir");
    await symlink(canaryProbeFile, symlinkFileToDataDir);
    await symlink(sealedDataDir, symlinkDirToDataDir);

    // 1. Direct guard helper checks
    await expect(
      assertPathOutsideSealedDataDir(canaryProbeFile, sealedDataDir, "inspect"),
    ).rejects.toThrow(/sealed data folder \(dataDir\)/i);
    await expect(
      assertPathOutsideSealedDataDir(symlinkFileToDataDir, sealedDataDir, "inspect"),
    ).rejects.toThrow(/sealed data folder \(dataDir\)|symlink/i);

    // 2. Direct validateAvatarStudioAnpack refuses dataDir and symlink-to-dataDir with ZERO leaked filenames
    const directValDataDir = await validateAvatarStudioAnpack(sealedDataDir, { sealedDataDir });
    expect(directValDataDir.ok).toBe(false);
    expect(JSON.stringify(directValDataDir)).not.toContain(canarySecretName);
    expect(JSON.stringify(directValDataDir)).not.toContain("probe.json");
    expect(JSON.stringify(directValDataDir)).not.toContain("TOP_SECRET_DATA_DIR_CANARY_999");

    const directValSymlink = await validateAvatarStudioAnpack(symlinkDirToDataDir, {
      sealedDataDir,
    });
    expect(directValSymlink.ok).toBe(false);
    expect(JSON.stringify(directValSymlink)).not.toContain(canarySecretName);

    // 3. 3D exportAvatarStudioAnpack refuses sourceModelPath inside sealedDataDir
    await expect(
      exportAvatarStudioAnpack({
        outDir: exportOutDir,
        mode: "3d",
        id: "qa-b4-3d",
        name: "QA B4 3D",
        author: "Tester",
        sourceModelPath: canaryGlbFile,
        dataDir: sealedDataDir,
      }),
    ).rejects.toThrow(/sealed data folder \(dataDir\)/i);

    // 4. Live IPC handlers (inspectSource + validateAnpack) refuse dataDir & symlinks cleanly
    const handlers = new Map<string, (event: unknown, arg?: unknown) => Promise<unknown>>();
    const handleSpy = vi
      .spyOn(ipcMain, "handle")
      .mockImplementation((channel, fn) => {
        handlers.set(channel, fn as (event: unknown, arg?: unknown) => Promise<unknown>);
      });
    cleanups.push(() => handleSpy.mockRestore());

    const trustedEvent = { sender: { id: 777 } };
    registerAvatarStudioIpc({
      assertSettingsWindow: (ev) => {
        if (ev !== trustedEvent) throw new Error("Untrusted window");
      },
      assertDataUnlocked: () => undefined,
      dataDir: () => sealedDataDir,
    });

    const inspectHandler = handlers.get(AVATAR_STUDIO_IPC_CHANNELS.inspectSource);
    const validateHandler = handlers.get(AVATAR_STUDIO_IPC_CHANNELS.validateAnpack);
    if (!inspectHandler || !validateHandler) {
      throw new Error("Expected inspectSource and validateAnpack handlers");
    }

    await expect(
      inspectHandler(trustedEvent, { filePath: canaryProbeFile }),
    ).rejects.toThrow(/sealed data folder \(dataDir\)/i);
    await expect(
      inspectHandler(trustedEvent, { filePath: symlinkFileToDataDir }),
    ).rejects.toThrow(/sealed data folder \(dataDir\)|symlink/i);

    const ipcValRes = (await validateHandler(trustedEvent, {
      packDir: sealedDataDir,
    })) as { ok: boolean; violations: string[] };
    expect(ipcValRes.ok).toBe(false);
    expect(JSON.stringify(ipcValRes)).not.toContain(canarySecretName);
    expect(JSON.stringify(ipcValRes)).not.toContain("TOP_SECRET_DATA_DIR_CANARY_999");
  });

  it("BLOCKER-5: Avatar Studio bundled MIT 2D rig auto-attaches inline SVG asset loader with zero file:// fetch attempts", async () => {
    const win = new Window({ url: "http://127.0.0.1/settings.html" });
    cleanups.push(() => win.close());
    const g = globalThis as Record<string, unknown>;
    const prevDoc = g["document"];
    const prevWindow = g["window"];
    const prevFetch = globalThis.fetch;
    const fetchCalls: string[] = [];

    g["document"] = win.document;
    g["window"] = win;
    globalThis.fetch = (async (input: unknown) => {
      fetchCalls.push(String(input));
      throw new Error(`Unexpected network/file fetch for bundled 2D rig: ${String(input)}`);
    }) as typeof fetch;
    cleanups.push(() => {
      g["document"] = prevDoc;
      g["window"] = prevWindow;
      globalThis.fetch = prevFetch;
    });

    interface ViewportSnapshotLike {
      mode: "3d" | "2d";
      loadedAssetName: string;
    }
    interface ViewportLike {
      load2dRig(rig: Rig2dManifest): Promise<ViewportSnapshotLike>;
      dispose(): Promise<void>;
    }
    interface PanelHandleLike {
      getViewportSnapshot(): ViewportSnapshotLike;
      unmount(): Promise<void>;
    }

    const { AvatarStudioViewport } = await importRendererMod<{
      AvatarStudioViewport: new (opts: Record<string, unknown>) => ViewportLike;
    }>("src/renderer/src/avatarStudio/studioViewport.ts");
    const { getBundledCanonical2DRig } = await importRendererMod<{
      getBundledCanonical2DRig: () => Rig2dManifest;
    }>("src/renderer/src/bundled2dRig.ts");
    const { mountAvatarStudioPanel } = await importRendererMod<{
      mountAvatarStudioPanel: (
        container: unknown,
        bridge: Record<string, unknown>,
        opts?: Record<string, unknown>,
      ) => PanelHandleLike;
    }>("src/renderer/src/settings/avatarStudioPanel.ts");

    const fakeCtx2d = {
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      drawImage: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      createRadialGradient: () => ({ addColorStop: vi.fn() }),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
      globalAlpha: 1,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      canvas: { width: 360, height: 360 },
    };

    const canvas3d = win.document.createElement("canvas");
    const canvas2d = win.document.createElement("canvas");
    canvas2d.width = 360;
    canvas2d.height = 360;

    // 1. Direct viewport.load2dRig(bundledRig) WITHOUT explicit loadAsset auto-attaches inline SVG loader
    const viewport = new AvatarStudioViewport({
      canvas3d,
      canvas2d,
      ctx2d: fakeCtx2d,
    });
    cleanups.push(() => viewport.dispose());

    const bundledRig = getBundledCanonical2DRig();
    const snap = await viewport.load2dRig(bundledRig);
    expect(snap.mode).toBe("2d");
    expect(snap.loadedAssetName).toBe(bundledRig.name);
    expect(fetchCalls).toEqual([]);

    // 2. Panel "Load Bundled MIT 2D Rig" button passes inline SVG loader cleanly with 0 fetch attempts
    const container = win.document.createElement("div");
    win.document.body.appendChild(container);
    const panel = mountAvatarStudioPanel(
      container,
      {
        avatarStudio: {
          inspectSource: vi.fn(),
          exportAnpack: vi.fn(),
          validateAnpack: vi.fn(),
          setStageContextYield: vi.fn(async () => ({
            active: false,
            mainStageYielded: false,
            activeSessions: [],
            reason: "test",
          })),
          getStageContextYieldStatus: vi.fn(async () => ({
            active: false,
            mainStageYielded: false,
            activeSessions: [],
            reason: "test",
          })),
        },
      },
      { ctx2d: fakeCtx2d },
    );
    cleanups.push(() => panel.unmount());

    const loadBtn = container.querySelector("#avatar-studio-load-sample-2d") as { click(): void } | null;
    if (!loadBtn) throw new Error("Expected #avatar-studio-load-sample-2d button");
    loadBtn.click();
    await vi.waitFor(() => {
      expect(panel.getViewportSnapshot().mode).toBe("2d");
      expect(panel.getViewportSnapshot().loadedAssetName).toBe(bundledRig.name);
    });
    expect(fetchCalls).toEqual([]);
  });

  it("MINOR-1: exposes all LIVE_CONNECTORS_IPC_CHANNELS in preload/settings.ts and supports write-only ambientPresence SettingsPatch", async () => {
    const preloadSrc = await readFile(join(REPO_ROOT, "src/preload/settings.ts"), "utf8");
    for (const channel of Object.values(LIVE_CONNECTORS_IPC_CHANNELS)) {
      expect(preloadSrc).toContain(channel);
    }

    const parsed = SettingsPatchSchema.parse({
      ambientPresence: {
        enabled: true,
        homeAssistantUrl: "https://192.168.1.40:8123",
        homeAssistantToken: "eyJ.secret.token",
        certSha256: "b".repeat(64),
        scenes: { gaming: "scene.gaming_mode" },
        debounceMs: 600_000,
        hysteresisMs: 30_000,
      },
    });
    expect(parsed.ambientPresence?.enabled).toBe(true);
    expect(parsed.ambientPresence?.homeAssistantToken).toBe("eyJ.secret.token");

    const clearParsed = SettingsPatchSchema.parse({
      ambientPresence: { clearHomeAssistantToken: true },
    });
    expect(clearParsed.ambientPresence?.clearHomeAssistantToken).toBe(true);
  });

  it("MINOR-2: lazily creates LlamaRpcTunnelManager ONLY when managedLlamaServer.rpcTunnels is explicitly configured (null at boot)", async () => {
    const dir = await makeTempDir("astra-p6-qa-m2-");
    const cfgStore = new ConfigStore(join(dir, "config.json"));
    const router = new ModelRouter({
      userAddress: () => "Commander",
      home: dir,
      userName: "test",
    });
    const fakeEngine = {
      createLocalLlamaBridge: () => ({
        isLoaded: () => false,
        prompt: async () => "",
      }),
    };

    const handlers = createCloudCascadeHandlers({
      config: cfgStore,
      dataPath: dir,
      getModelRouter: () => router,
      getEngine: () => fakeEngine as unknown as Parameters<typeof createCloudCascadeHandlers>[0]["getEngine"] extends () => infer R ? R : never,
      getBrain: () => null,
      getRecall: () => null,
      getResourceGovernor: () => null,
      getGameWatch: () => null,
      getCustomBrainManager: () => null,
      getCloudProfileCard: () => null,
      getOfflineCoordinator: () => null,
      getMcpHub: () => null,
      getDataRoutingPolicy: () => null,
      getCostAudit: () => null,
      getIpcServer: () => null,
      getHybridPipeline: () => null,
      activeMcpServers: () => [],
      syncWithPairedPeers: async () => ({ syncedPeers: 0 }),
      syncVaultRagFromConfig: () => undefined,
      syncDreamingTimer: () => undefined,
      syncOfflineTimer: () => undefined,
      showNotice: () => undefined,
      offMachineConsentedTargets: new Set<string>(),
    });

    // 1. Default config -> zero LlamaRpcTunnelManager allocated
    expect(handlers.getRpcTunnelManager()).toBeNull();
    handlers.registerProvidersFromConfig(ConfigSchema.parse({}));
    expect(handlers.getRpcTunnelManager()).toBeNull();

    // 2. Managed llama-server enabled WITHOUT rpcTunnels -> still null (zero idle cost!)
    const cfgNoRpc = ConfigSchema.parse({
      inference: {
        managedLlamaServer: {
          enabled: true,
          modelPath: join(dir, "model.gguf"),
        },
      },
    });
    handlers.registerProvidersFromConfig(cfgNoRpc);
    expect(handlers.getRpcTunnelManager()).toBeNull();

    // 3. Managed llama-server WITH explicit rpcTunnels -> lazily instantiated!
    const cfgWithRpc = ConfigSchema.parse({
      inference: {
        managedLlamaServer: {
          enabled: true,
          modelPath: join(dir, "model.gguf"),
          rpcTunnels: [
            {
              mode: "ssh",
              fullMirrorTrusted: true,
              remoteHost: "192.168.1.99",
              localEndpoint: "127.0.0.1:50052",
              remoteLoopbackTarget: "127.0.0.1:50052",
              strictHostKeyChecking: true,
            },
          ],
        },
      },
    });
    handlers.registerProvidersFromConfig(cfgWithRpc);
    expect(handlers.getRpcTunnelManager()).not.toBeNull();

    // 4. Disposing managedLlamaServer tears down and clears rpcTunnelManager back to null
    await handlers.disposeManagedLlamaServer();
    expect(handlers.getRpcTunnelManager()).toBeNull();
  });

  it("MINOR-3: AmbientContinuityController.syncFromConfig() applies live configSet/config.patch updates and CompanionSenses presence forwards to onPhonePresenceTransition", async () => {
    const dir = await makeTempDir("astra-p6-qa-m3-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const p6 = daemon.getP6AmbientAndAncs();
    if (!p6) throw new Error("Expected P6 ambient/ANCS subsystem");
    expect(p6.ambient.status().enabled).toBe(false);

    // 1. configSet(..., { applyLive: true }) syncs AmbientPresenceEngine live
    await daemon.configSet(
      "ambientPresence",
      {
        enabled: true,
        homeAssistantUrl: "http://192.168.1.50:8123",
        homeAssistantToken: "live-ha-token-canary",
        certSha256: "",
        scenes: { away: "scene.away_mode", gaming: "scene.gaming_mode" },
        debounceMs: 600_000,
        hysteresisMs: 30_000,
      },
      { applyLive: true },
    );
    expect(p6.ambient.status().enabled).toBe(true);
    expect(p6.ambient.status().endpointConfigured).toBe(true);
    expect(p6.ambient.status().mappedStates).toEqual(expect.arrayContaining(["away", "gaming"]));

    // 2. config.patch RPC also triggers syncFromConfig()
    const patchHandler = daemon.getRegisteredRpcHandler("config.patch");
    if (!patchHandler) throw new Error("Expected config.patch RPC handler");
    await patchHandler(
      {
        patch: {
          ambientPresence: {
            enabled: true,
            homeAssistantUrl: "http://192.168.1.50:8123",
            homeAssistantToken: "live-ha-token-canary",
            certSha256: "",
            scenes: { away: "scene.away_mode", focus: "scene.deep_focus" },
            debounceMs: 600_000,
            hysteresisMs: 30_000,
          },
        },
      },
      { emitEvent: () => undefined },
    );
    expect(p6.ambient.status().mappedStates).toContain("focus");

    // 3. CompanionSenses presence transitions forward cleanly to AmbientPresenceEngine macro state
    const senses = daemon.getCompanionSenses();
    if (!senses) throw new Error("Expected CompanionSenses on daemon");
    senses.configure({ presenceEnabled: true, lockOnAway: false });
    const evalSpy = vi.spyOn(p6.ambient, "evaluateSignal");
    await senses.updatePresence({ state: "away", source: "combined", deviceName: "Owner iPhone" });
    await vi.waitFor(() => {
      expect(evalSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "macro",
          actorRole: "owner",
          phonePresence: "away",
        }),
      );
    });
    await senses.updatePresence({ state: "home", source: "combined", deviceName: "Owner iPhone" });
    await vi.waitFor(() => {
      expect(evalSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "macro",
          actorRole: "owner",
          phonePresence: "home",
        }),
      );
    });
    evalSpy.mockRestore();
  });

  it("MINOR-4: configSet('handsOff', true, { applyLive: true }) and RPC config.patch handsOff delegate directly to setHandsOff kill-switches", async () => {
    const dir = await makeTempDir("astra-p6-qa-m4-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const missions = daemon.getMissions();
    const p6 = daemon.getP6AmbientAndAncs();
    const tracker = daemon.getLongBuildTracker();
    if (!missions || !p6) throw new Error("Expected missions and P6 subsystems");

    // 1. configSet("handsOff", true, { applyLive: true }) aborts active sub-worker, build, ANCS & Ambient
    let sw1Started!: () => void;
    const sw1Ready = new Promise<void>((r) => {
      sw1Started = r;
    });
    const sw1Promise = missions.runSubWorker({
      title: "m4-configset-sw",
      execute: async (ctx) => {
        sw1Started();
        await new Promise<void>((done) => {
          ctx.signal.addEventListener("abort", () => done(), { once: true });
        });
        return "done";
      },
    });
    const b1 = tracker.startBuild({
      buildId: "m4-build-1",
      tool: "cmake",
      projectName: "Core",
      workspace: dir,
    });
    await sw1Ready;

    await daemon.configSet("handsOff", true, { applyLive: true });
    const sw1Res = await sw1Promise;
    expect(sw1Res.status).toBe("aborted");
    expect(tracker.getBuild(b1.buildId)?.status).toBe("cancelled");
    expect(p6.ancs.status().handsOff).toBe(true);
    expect(p6.ambient.isHandsOff).toBe(true);

    // 2. RPC config.patch { handsOff: false } then { handsOff: true } delegates cleanly without bypass
    const patchHandler = daemon.getRegisteredRpcHandler("config.patch");
    if (!patchHandler) throw new Error("Expected config.patch RPC handler");
    await patchHandler({ patch: { handsOff: false } }, { emitEvent: () => undefined });
    expect(p6.ambient.isHandsOff).toBe(false);

    let wf2Started!: () => void;
    const wf2Ready = new Promise<void>((r) => {
      wf2Started = r;
    });
    const wf2Runner = new WasmWorkflowRunner({
      executor: async (req) => {
        wf2Started();
        return await new Promise((resolveStep) => {
          req.signal.addEventListener(
            "abort",
            () => resolveStep({ ok: false, aborted: true, error: "hands-off" }),
            { once: true },
          );
        });
      },
    });
    const wf2Promise = wf2Runner.run({
      id: "m4-patch-wf",
      steps: [{ id: "s1", pluginId: "p1", action: "noop", capabilities: ["pure_compute"] }],
    });
    await wf2Ready;

    await patchHandler({ patch: { handsOff: true } }, { emitEvent: () => undefined });
    const wf2Res = await wf2Promise;
    expect(wf2Res.status).toBe("aborted");
    expect(p6.ancs.status().handsOff).toBe(true);
    expect(p6.ambient.isHandsOff).toBe(true);
  });

  it.skipIf(!HAS_LUAJIT && !LUAJIT_REQUIRED)(
    "MINOR-5: Neovim protocol.candidate_state_paths returns strictly { override_path } when override is given (ignoring XDG & env vars)",
    () => {
      if (!HAS_LUAJIT) {
        throw new Error(
          `Expected ${LUAJIT_BIN} to be installed on Linux CI (install luajit in .github/workflows/ci.yml).`,
        );
      }
    const luaRoot = join(REPO_ROOT, "ide-bridge", "neovim", "lua");
    const overridePath = "/tmp/isolated-test-override/ide-bridge.json";
    const snippet = [
      `package.path = ${JSON.stringify(`${luaRoot}/?.lua;${luaRoot}/?/init.lua;`)} .. package.path`,
      `local protocol = require("astra_bridge.protocol")`,
      `local paths = protocol.candidate_state_paths(${JSON.stringify(overridePath)})`,
      `assert(#paths == 1, "expected exactly 1 path, got " .. tostring(#paths))`,
      `assert(paths[1] == ${JSON.stringify(overridePath)}, "unexpected path: " .. tostring(paths[1]))`,
      `io.stdout:write("LUA_OVERRIDE_ONLY_OK\\n")`,
    ].join("\n");

    const out = execFileSync("/usr/bin/luajit", ["-e", snippet], {
      encoding: "utf8",
      env: {
        ...process.env,
        ASTRA_IDE_BRIDGE_STATE: "/host/should-be-ignored/ide-bridge.json",
        XDG_RUNTIME_DIR: "/host/should-be-ignored-rt",
        XDG_CACHE_HOME: "/host/should-be-ignored-cache",
      },
    });
    expect(out.trim()).toBe("LUA_OVERRIDE_ONLY_OK");
  });

  it("MINOR-6 + Blocker-1 completeness: screenLock.set RPC locks/unlocks daemon synchronously and main/index.ts wires attached-mode screenLock.set & syncHandsOffConsumers", async () => {
    const dir = await makeTempDir("astra-p6-qa-m6-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const p6 = daemon.getP6AmbientAndAncs();
    const missions = daemon.getMissions();
    const lockHandler = daemon.getRegisteredRpcHandler("screenLock.set");
    if (!p6 || !missions || !lockHandler) {
      throw new Error("Expected screenLock.set RPC handler, missions, and P6 subsystems");
    }

    let swStarted!: () => void;
    const swReady = new Promise<void>((r) => {
      swStarted = r;
    });
    const swPromise = missions.runSubWorker({
      title: "m6-screenlock-sw",
      execute: async (ctx) => {
        swStarted();
        await new Promise<void>((done) => {
          ctx.signal.addEventListener("abort", () => done(), { once: true });
        });
        return "done";
      },
    });
    await swReady;

    const lockRes = await lockHandler({ locked: true }, { emitEvent: () => undefined });
    expect(lockRes).toEqual({ ok: true, locked: true });
    expect((await swPromise).status).toBe("aborted");
    expect(p6.ancs.status().locked).toBe(true);
    expect(p6.ambient.isLocked).toBe(true);

    const unlockRes = await lockHandler({ locked: false }, { emitEvent: () => undefined });
    expect(unlockRes).toEqual({ ok: true, locked: false });
    expect(p6.ancs.status().locked).toBe(false);
    expect(p6.ambient.isLocked).toBe(false);

    // Verify main/index.ts wires syncHandsOffConsumers -> settings.notifyHandsOff and attached-mode screenLock.set
    const mainSrc = await readFile(join(REPO_ROOT, "src/main/index.ts"), "utf8");
    const syncFnIdx = mainSrc.indexOf("function syncHandsOffConsumers(off: boolean)");
    expect(mainSrc.slice(syncFnIdx, syncFnIdx + 260)).toContain("settings.notifyHandsOff(off)");

    const sleepIdx = mainSrc.indexOf("const onPowerSleepOrLock =");
    expect(mainSrc.slice(sleepIdx, sleepIdx + 950)).toContain(
      'attachedClient.call("screenLock.set", { locked: true })',
    );

    const wakeIdx = mainSrc.indexOf("const onPowerWakeOrUnlock =");
    const wakeSlice = mainSrc.slice(wakeIdx, wakeIdx + 600);
    expect(wakeSlice).toContain("settings.notifyVaultLocked(stillLocked)");
    expect(wakeSlice).toContain('attachedClient.call("screenLock.set", { locked: false })');
  });

  it("ROUND-2 BLOCKER-1: masks, seals, rehydrates, and restores masked inference.managedLlamaServer.rpcTunnels[*].clientKeyPem (with and without id)", async () => {
    const pemWithId =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC1CANARYID1\n-----END PRIVATE KEY-----";
    const pemNoId =
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC2CANARYNOID2\n-----END PRIVATE KEY-----";

    const cfg = ConfigSchema.parse({
      inference: {
        managedLlamaServer: {
          enabled: false,
          rpcTunnels: [
            {
              id: "gpu-rig-a",
              mode: "mtls",
              fullMirrorTrusted: true,
              remoteHost: "192.168.10.21",
              remotePort: 50052,
              expectedServerCertSha256: "a".repeat(64),
              clientCertPem: "-----BEGIN CERTIFICATE-----\nCERTA\n-----END CERTIFICATE-----",
              clientKeyPem: pemWithId,
            },
            {
              mode: "mtls",
              fullMirrorTrusted: true,
              remoteHost: "192.168.10.22",
              remotePort: 50053,
              expectedServerCertSha256: "b".repeat(64),
              clientCertPem: "-----BEGIN CERTIFICATE-----\nCERTB\n-----END CERTIFICATE-----",
              clientKeyPem: pemNoId,
            },
          ],
        },
      },
    });

    // 1. maskConfigSecrets masks EVERY rpcTunnels[*].clientKeyPem
    const masked = maskConfigSecrets(cfg as unknown as Record<string, unknown>) as typeof cfg;
    const maskedTunnels = masked.inference.managedLlamaServer?.rpcTunnels ?? [];
    expect(maskedTunnels).toHaveLength(2);
    expect(maskedTunnels[0]?.mode === "mtls" && maskedTunnels[0].clientKeyPem).toBe(MASKED_SECRET);
    expect(maskedTunnels[1]?.mode === "mtls" && maskedTunnels[1].clientKeyPem).toBe(MASKED_SECRET);
    expect(JSON.stringify(masked)).not.toContain("BEGIN PRIVATE KEY");

    // 2. collectConfigSecrets + mergeConfigSecrets round-trip both sealed PEMs
    const secrets = collectConfigSecrets(cfg as unknown as Record<string, unknown>);
    expect(Object.values(secrets)).toEqual(expect.arrayContaining([pemWithId, pemNoId]));
    const blanked = structuredClone(cfg);
    for (const tunnel of blanked.inference.managedLlamaServer?.rpcTunnels ?? []) {
      if (tunnel.mode === "mtls") tunnel.clientKeyPem = "";
    }
    const merged = mergeConfigSecrets(blanked as unknown as Record<string, unknown>, secrets);
    expect(merged.plaintextFound).toBe(false);
    const mergedTunnels = (merged.config as typeof cfg).inference.managedLlamaServer?.rpcTunnels ?? [];
    expect(mergedTunnels[0]?.mode === "mtls" && mergedTunnels[0].clientKeyPem).toBe(pemWithId);
    expect(mergedTunnels[1]?.mode === "mtls" && mergedTunnels[1].clientKeyPem).toBe(pemNoId);

    // 3. restoreMaskedConfigPatch preserves clientKeyPem matched by id, remoteHost:remotePort, and index
    const restored = restoreMaskedConfigPatch(
      {
        inference: {
          managedLlamaServer: {
            rpcTunnels: [
              // Swapped order & id-less remoteHost:remotePort match
              {
                mode: "mtls",
                fullMirrorTrusted: true,
                remoteHost: "192.168.10.22",
                remotePort: 50053,
                expectedServerCertSha256: "b".repeat(64),
                clientCertPem: "-----BEGIN CERTIFICATE-----\nCERTB\n-----END CERTIFICATE-----",
                clientKeyPem: MASKED_SECRET,
              },
              {
                id: "gpu-rig-a",
                mode: "mtls",
                fullMirrorTrusted: true,
                remoteHost: "192.168.10.21",
                remotePort: 50052,
                expectedServerCertSha256: "a".repeat(64),
                clientCertPem: "-----BEGIN CERTIFICATE-----\nCERTA\n-----END CERTIFICATE-----",
                clientKeyPem: MASKED_SECRET,
              },
            ],
          },
        },
      },
      cfg,
    ) as typeof cfg;
    const restoredTunnels = restored.inference.managedLlamaServer?.rpcTunnels ?? [];
    expect(restoredTunnels[0]?.mode === "mtls" && restoredTunnels[0].clientKeyPem).toBe(pemNoId);
    expect(restoredTunnels[1]?.mode === "mtls" && restoredTunnels[1].clientKeyPem).toBe(pemWithId);

    // 4. Live AstraDaemon configView/configGet (showSecrets: false) never leaks private key PEM
    const dir = await makeTempDir("astra-p6-qa-r2b1-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    await daemon.configSet(
      "inference.managedLlamaServer",
      cfg.inference.managedLlamaServer,
      { applyLive: false },
    );
    const publicView = daemon.configView({ showSecrets: false });
    expect(JSON.stringify(publicView)).not.toContain("BEGIN PRIVATE KEY");
    const pubTunnels = publicView.inference.managedLlamaServer?.rpcTunnels ?? [];
    expect(pubTunnels[0]?.mode === "mtls" && pubTunnels[0].clientKeyPem).toBe(MASKED_SECRET);
    expect(pubTunnels[1]?.mode === "mtls" && pubTunnels[1].clientKeyPem).toBe(MASKED_SECRET);
  });

  it("ROUND-2 MINOR-1: SettingsController ambientPresence guards MASKED_SECRET token overwrite and invokes onAmbientPresenceChanged live", async () => {
    resetElectronBus();
    const dir = await makeTempDir("astra-p6-qa-r2m1-");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    let ambientCallbackCount = 0;
    const controller = createSettingsController({
      appOrigin: "astranavi://app",
      config: daemon.getConfigStore(),
      engine: () => daemon.getEngine(),
      memoryStore: () => daemon.getMemoryStore(),
      archive: () => null,
      traces: new TraceKeeper(10),
      noticeWatch: () => null,
      initiative: () => null,
      reach: () => null,
      searchBudget: () => null,
      designedVoices: () => [],
      fullVoiceReady: () => false,
      createVoice: async () => undefined,
      chooseBrain: () => undefined,
      chooseLean: () => undefined,
      chooseLanguage: () => undefined,
      chooseVoice: () => undefined,
      setHandsOff: async () => undefined,
      forgetConversations: async () => undefined,
      showLearned: async () => undefined,
      showActions: async () => undefined,
      showSelfCheck: async () => undefined,
      recentErrors: () => [],
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
      onAmbientPresenceChanged: () => {
        ambientCallbackCount += 1;
        daemon.getAmbientContinuity().syncFromConfig();
      },
    });
    controller.openSettings();
    controller.registerSettingsIpc();

    const saveHandler = electronBus().invokeHandlers.get("settings:save");
    const win = electronBus().windows.at(-1);
    if (!saveHandler || !win) throw new Error("Expected settings:save handler and settings window");
    const validEvent = { sender: win.webContents };

    // 1. Save real HA token & enable ambientPresence -> live sync updates AmbientPresenceEngine
    await saveHandler(validEvent, {
      ambientPresence: {
        enabled: true,
        homeAssistantUrl: "http://192.168.1.55:8123",
        homeAssistantToken: "eyJ.real.ha.token.canary",
        scenes: { away: "scene.away_mode" },
      },
    });
    expect(ambientCallbackCount).toBe(1);
    expect(daemon.getConfigStore().value.ambientPresence.homeAssistantToken).toBe(
      "eyJ.real.ha.token.canary",
    );
    expect(daemon.getP6AmbientAndAncs()?.ambient.status().enabled).toBe(true);
    expect(daemon.getP6AmbientAndAncs()?.ambient.status().endpointConfigured).toBe(true);

    // 2. Saving other ambientPresence fields with MASKED_SECRET must NEVER clobber the real token
    await saveHandler(validEvent, {
      ambientPresence: {
        homeAssistantToken: MASKED_SECRET,
        scenes: { gaming: "scene.gaming_mode" },
      },
    });
    expect(ambientCallbackCount).toBe(2);
    expect(daemon.getConfigStore().value.ambientPresence.homeAssistantToken).toBe(
      "eyJ.real.ha.token.canary",
    );
    expect(daemon.getP6AmbientAndAncs()?.ambient.status().mappedStates).toEqual(
      expect.arrayContaining(["away", "gaming"]),
    );

    // 3. main/index.ts wires onAmbientPresenceChanged for both in-process daemon and attachedClient
    const mainSrc = await readFile(join(REPO_ROOT, "src/main/index.ts"), "utf8");
    const idx = mainSrc.indexOf("onAmbientPresenceChanged:");
    expect(idx).toBeGreaterThan(-1);
    const slice = mainSrc.slice(idx, idx + 360);
    expect(slice).toContain("daemon.getAmbientContinuity().syncFromConfig()");
    expect(slice).toContain('attachedClient.call("config.patch"');
  });

  it("ROUND-2 BLOCKER-5: settings.html & HTTP CSP allow img-src 'self' blob:, inline SVG loader uses/revokes blob: URLs, and load2dRig loads layers strictly once", async () => {
    // 1. Both settings.html meta CSP and buildAppPageCspHeader('settings') allow blob: in img-src (and not data:)
    const settingsHtml = await readFile(join(REPO_ROOT, "src/renderer/settings.html"), "utf8");
    const metaMatch = settingsHtml.match(
      /<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]+content="([^"]+)"/i,
    );
    const metaCsp = metaMatch?.[1] ?? "";
    expect(metaCsp).toContain("img-src 'self' blob:");
    expect(metaCsp).not.toMatch(/img-src[^;]*data:/);

    const headerCsp = buildAppPageCspHeader("settings");
    expect(headerCsp).toContain("img-src 'self' blob:");
    expect(headerCsp).not.toMatch(/img-src[^;]*data:/);

    // 2. createInlineSvg2DAssetLoader uses same-origin blob: URLs (zero data: URIs) and revokes on onload & onerror
    const { getBundledSample2DRig, createInlineSvg2DAssetLoader } = await importRendererMod<{
      getBundledSample2DRig(): {
        svgByRelPath: ReadonlyMap<string, string>;
        canonicalManifest: Rig2dManifest;
      };
      createInlineSvg2DAssetLoader(
        svgByRelPath: ReadonlyMap<string, string>,
        options?: {
          ImageCtor?: new () => {
            src: string;
            decoding?: string;
            complete?: boolean;
            naturalWidth?: number;
            onload: (() => void) | null;
            onerror: (() => void) | null;
          };
          urlApi?: {
            createObjectURL?: (obj: Blob) => string;
            revokeObjectURL?: (url: string) => void;
          };
        },
      ): (assetPath: string) => Promise<unknown>;
    }>("src/renderer/src/bundled2dRig.ts");

    const bundled = getBundledSample2DRig();
    const firstPath = bundled.svgByRelPath.keys().next().value;
    if (!firstPath) throw new Error("Expected at least one SVG asset in bundled 2D rig");

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const seenImgSrcs: string[] = [];
    let failNext = false;

    class MockBrowserImage {
      decoding = "auto";
      complete = false;
      naturalWidth = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src(): string {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        seenImgSrcs.push(value);
        queueMicrotask(() => {
          if (failNext) {
            this.onerror?.();
          } else {
            this.complete = true;
            this.naturalWidth = 128;
            this.onload?.();
          }
        });
      }
    }

    const loader = createInlineSvg2DAssetLoader(bundled.svgByRelPath, {
      ImageCtor: MockBrowserImage,
      urlApi: {
        createObjectURL: (blob: Blob) => {
          expect(blob.type).toBe("image/svg+xml");
          const url = `blob:astranavi://app/${createdUrls.length + 1}`;
          createdUrls.push(url);
          return url;
        },
        revokeObjectURL: (url: string) => {
          revokedUrls.push(url);
        },
      },
    });

    const loadedImg = await loader(firstPath);
    expect(loadedImg).toBeInstanceOf(MockBrowserImage);
    failNext = true;
    const failedImg = await loader(firstPath);
    expect(failedImg).toBeNull();

    expect(createdUrls).toHaveLength(2);
    expect(revokedUrls).toEqual(createdUrls);
    for (const src of seenImgSrcs) {
      expect(src.startsWith("blob:")).toBe(true);
      expect(src.startsWith("data:")).toBe(false);
    }

    // 3. AvatarStudioViewport.load2dRig loads every layer strictly ONCE (no 2x double-load via open('2d'))
    const win = new Window();
    cleanups.push(() => {
      void win.happyDOM.close();
    });
    const fakeCtx2d = {
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate: vi.fn(),
      scale: vi.fn(),
      drawImage: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      ellipse: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      fillRect: vi.fn(),
      createRadialGradient: () => ({ addColorStop: vi.fn() }),
      createLinearGradient: () => ({ addColorStop: vi.fn() }),
      globalAlpha: 1,
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      lineCap: "round",
      lineJoin: "round",
      canvas: { width: 360, height: 360 },
    };

    const { AvatarStudioViewport } = await importRendererMod<{
      AvatarStudioViewport: new (opts: Record<string, unknown>) => {
        load2dRig(
          rig: Rig2dManifest,
          loadAsset?: (assetPath: string) => Promise<unknown>,
        ): Promise<{ mode: string; loadedAssetName: string }>;
        dispose(): Promise<void>;
      };
    }>("src/renderer/src/avatarStudio/studioViewport.ts");

    const viewport = new AvatarStudioViewport({
      canvas3d: win.document.createElement("canvas"),
      canvas2d: win.document.createElement("canvas"),
      ctx2d: fakeCtx2d,
    });
    cleanups.push(() => viewport.dispose());

    const loadedAssetPaths: string[] = [];
    const countingLoader = async (assetPath: string): Promise<unknown> => {
      loadedAssetPaths.push(assetPath);
      return { width: 128, height: 128, assetPath };
    };

    const snap = await viewport.load2dRig(bundled.canonicalManifest, countingLoader);
    expect(snap.mode).toBe("2d");
    expect(snap.loadedAssetName).toBe(bundled.canonicalManifest.name);
    // Each unique rig asset is loaded strictly once (no 2x double-load from open('2d') + reload)
    expect(loadedAssetPaths.length).toBeGreaterThanOrEqual(bundled.canonicalManifest.layers.length);
    expect(loadedAssetPaths.length).toBe(new Set(loadedAssetPaths).size);
  });
});

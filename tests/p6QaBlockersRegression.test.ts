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
import { ModelRouter } from "../src/core/modelRouter.ts";
import {
  WasmWorkflowRunner,
  type WasmStepExecutor,
} from "../src/core/wasmWorkflowRunner.ts";
import { createCloudCascadeHandlers } from "../src/daemon/handlers/cloudCascadeHandlers.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { registerAvatarStudioIpc } from "../src/main/settingsHandlers/avatarStudioIpc.ts";
import { LIVE_CONNECTORS_IPC_CHANNELS } from "../src/main/settingsHandlers/connectorsSyncIpc.ts";
import { SettingsPatchSchema } from "../src/main/settingsSchema.ts";
import { AVATAR_STUDIO_IPC_CHANNELS } from "../src/shared/avatarStudioIpc.ts";
import type { Rig2dManifest } from "../src/shared/rig2dSchema.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const REPO_ROOT = resolve(import.meta.dirname, "..");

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

describe("Phase 6 Unified QA Regression Suite (Blockers 1-5 & Minors 1-2)", () => {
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
});

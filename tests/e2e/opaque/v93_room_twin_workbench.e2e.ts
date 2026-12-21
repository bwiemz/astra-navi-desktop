import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.ts";
import { ROOM_DIGITAL_TWIN_SEALED_FILE } from "../../../src/core/roomDigitalTwin.ts";
import { DaemonIpcClient } from "../../../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  RoomTwinActionResult,
  RoomTwinSnapshotView,
} from "../../../src/shared/v93RoomTwinIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof for Phase v9.3 Track 1:
 * Local Encrypted 3D Room Digital Twin, FLAME-Free ICT-FaceKit Ambient Relighting,
 * Hard License SBOM Gate & Tethered OpenXR Stereo AR (`tests/e2e/opaque/v93_room_twin_workbench.e2e.ts`).
 *
 * Exercises the REAL Workbench *3D Room Twin & Stereo AR* surface end-to-end:
 * - Zero preload chunks (`out/preload/chunks` absent) and all `room-twin:*` channels present
 * - Cold-boot `0` writes to `room-digital-twin.enc`
 * - SBOM gate badge (`0 Banned Hits`), honest `No XREAL Aura Attached` state, and `< 2 ms` L2 SH
 *   FLAME-free relighting diagnostic (`PASS:`)
 * - Live encrypted 3D observation ingestion (`0` plaintext on disk), live natural-language spatial
 *   recall (*"Where did I leave my soldering iron?"*), and 1-click **Erase Room Twin** (7-surface
 *   erasure, `residual=0`)
 * - Restart recovery + fail-closed vault-lock redaction (`VAULT_LOCKED`)
 *
 * Supports BOTH:
 * - Mode A: Live built Electron 45 CDP execution on `127.0.0.1` (`0` console/page errors)
 * - Mode B: Forced offline headless daemon fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
 */

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function pickEphemeralLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        rejectPort(new Error("Could not allocate loopback port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolvePort(port));
    });
  });
}

interface CdpTarget {
  readonly id: string;
  readonly type: string;
  readonly title: string;
  readonly url: string;
  readonly webSocketDebuggerUrl?: string;
}

class LoopbackCdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (err: Error) => void }
  >();
  readonly pageExceptions: string[] = [];
  readonly consoleErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      let msg: {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { message?: string };
      };
      try {
        msg = JSON.parse(raw) as typeof msg;
      } catch {
        return;
      }
      if (typeof msg.id === "number") {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === "Runtime.exceptionThrown") {
        const details = msg.params?.["exceptionDetails"] as { text?: string } | undefined;
        this.pageExceptions.push(details?.text ?? JSON.stringify(msg.params));
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.["type"] === "error") {
        this.consoleErrors.push(JSON.stringify(msg.params?.["args"] ?? []));
      }
    });
  }

  static async connect(wsUrl: string): Promise<LoopbackCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      ws.addEventListener("open", () => resolveOpen(), { once: true });
      ws.addEventListener(
        "error",
        () => rejectOpen(new Error(`Failed to open loopback CDP socket: ${wsUrl}`)),
        { once: true },
      );
    });
    const client = new LoopbackCdpClient(ws);
    await client.send("Runtime.enable");
    return client;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolveSend, rejectSend) => {
      this.pending.set(id, { resolve: resolveSend, reject: rejectSend });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as {
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    };
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ??
          res.exceptionDetails.text ??
          "CDP evaluate exception",
      );
    }
    return res.result?.value as T;
  }

  async waitFor<T>(expr: string, timeoutMs = 20_000, label = expr): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = await this.eval<T>(expr);
      if (value) return value;
      await pause(120);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function listCdpTargets(port: number): Promise<CdpTarget[]> {
  const res = await fetch(`http://127.0.0.1:${port}/json`, { redirect: "error" });
  if (!res.ok) throw new Error(`CDP /json HTTP ${res.status}`);
  return (await res.json()) as CdpTarget[];
}

async function waitForCdpTarget(
  port: number,
  matcher: (t: CdpTarget) => boolean,
  timeoutMs = 25_000,
): Promise<CdpTarget> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const targets = await listCdpTargets(port);
      const found = targets.find((t) => t.webSocketDebuggerUrl && matcher(t));
      if (found) return found;
    } catch {
      // wait for Electron CDP listener
    }
    await pause(180);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for CDP target on port ${port}`);
}

const activeChildren: ChildProcess[] = [];
let activeDaemon: AstraDaemon | null = null;
let activeIpcClient: DaemonIpcClient | null = null;
let activeTmpRoot: string | null = null;

afterEach(async () => {
  if (activeIpcClient) {
    activeIpcClient.close();
    activeIpcClient = null;
  }
  if (activeDaemon) {
    await activeDaemon.stop().catch(() => undefined);
    activeDaemon = null;
  }
  while (activeChildren.length > 0) {
    const child = activeChildren.pop();
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      await new Promise<void>((done) => {
        const t = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          done();
        }, 3_000);
        child.once("exit", () => {
          clearTimeout(t);
          done();
        });
      });
    }
  }
  if (activeTmpRoot) {
    await rm(activeTmpRoot, { recursive: true, force: true }).catch(() => undefined);
    activeTmpRoot = null;
  }
});

describe("Phase v9.3 Track 1 Dual-Mode E2E: Workbench 3D Room Twin & Stereo AR", () => {
  it(
    "[Tier 2][v9.3] verifies 0 cold-boot writes, SBOM gate, <2 ms MIT L2 SH relighting diagnostic, encrypted room-digital-twin.enc spatial recall, 1-click Erase Room Twin, restart recovery, and vault-lock redaction",
    async () => {
      const electronBin = resolve(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const mainEntry = resolve(REPO_ROOT, "out/main/index.js");
      const preloadWorkbench = resolve(REPO_ROOT, "out/preload/workbench.cjs");
      const rendererWorkbench = resolve(REPO_ROOT, "out/renderer/workbench.html");

      expect(existsSync(mainEntry), "Built out/main/index.js must exist").toBe(true);
      expect(existsSync(preloadWorkbench), "Built out/preload/workbench.cjs must exist").toBe(true);
      expect(existsSync(rendererWorkbench), "Built out/renderer/workbench.html must exist").toBe(true);
      expect(existsSync(resolve(REPO_ROOT, "out/preload/chunks"))).toBe(false);

      const [workbenchPreloadSrc, workbenchHtml] = await Promise.all([
        readFile(preloadWorkbench, "utf8"),
        readFile(rendererWorkbench, "utf8"),
      ]);
      expect(workbenchPreloadSrc).toContain("room-twin:snapshot");
      expect(workbenchPreloadSrc).toContain("room-twin:configure");
      expect(workbenchPreloadSrc).toContain("room-twin:list-objects");
      expect(workbenchPreloadSrc).toContain("room-twin:query-recall");
      expect(workbenchPreloadSrc).toContain("room-twin:erase");
      expect(workbenchPreloadSrc).toContain("room-twin:run-diagnostic");
      expect(workbenchHtml).toContain("tab-room-twin");
      expect(workbenchHtml).toContain("panel-room-twin");

      const tmpRoot = join(tmpdir(), `astra-v93-room-twin-e2e-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const daemonSocket = join(tmpRoot, "daemon.sock");

      await Promise.all([
        mkdir(fakeHome, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(xdgCache, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
      ]);

      const sealedPath = join(dataDir, ROOM_DIGITAL_TWIN_SEALED_FILE);

      // ── Mode B: Forced Offline Headless Daemon Fallback ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const config = new ConfigStore(join(dataDir, "config.json"));
        await config.load();
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          config,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v93-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        expect(existsSync(sealedPath)).toBe(false);
        const initial = (await daemon.invokeRpc("roomTwin.snapshot", {})) as RoomTwinSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.twin.enabled).toBe(false);
        expect(initial.twin.sealedFileExists).toBe(false);
        expect(initial.sbomGate.ok).toBe(true);
        expect(initial.sbomGate.bannedHits).toBe(0);
        expect(initial.stereoAr.deviceStatus).toBe("no_xreal_aura_attached");
        expect(existsSync(sealedPath)).toBe(false);

        const diag = (await daemon.invokeRpc("roomTwin.runDiagnostic", {})) as RoomTwinActionResult;
        expect(diag.ok).toBe(true);
        expect(diag.code).toBe("DIAGNOSTIC_PASSED");
        expect(diag.snapshot.relighting.flameFree).toBe(true);
        expect(diag.snapshot.relighting.flameHashCount).toBe(0);
        expect(diag.snapshot.relighting.p95FrameMs ?? 99).toBeLessThan(2.0);
        expect(existsSync(sealedPath)).toBe(false);

        const cfgRes = (await daemon.invokeRpc("roomTwin.configure", {
          enabled: true,
        })) as RoomTwinActionResult;
        expect(cfgRes.ok).toBe(true);
        expect(cfgRes.snapshot.twin.enabled).toBe(true);

        const upRes = (await daemon.invokeRpc("roomTwin.upsertObservation", {
          objectLabel: "soldering iron",
          roomZone: "desk_workbench",
          bbox: { minX: 1.02, minY: 0.75, minZ: -0.46, maxX: 1.22, maxY: 0.81, maxZ: -0.38 },
          confidence: 0.95,
          engineSource: "clio",
        })) as RoomTwinActionResult;
        expect(upRes.ok).toBe(true);
        expect(existsSync(sealedPath)).toBe(true);

        const rawSealed = await readFile(sealedPath, "utf8");
        expect(rawSealed).not.toContain("soldering iron");
        expect(rawSealed).not.toContain("desk_workbench");

        const recallRes = (await daemon.invokeRpc("roomTwin.queryRecall", {
          query: "Where did I leave my soldering iron?",
        })) as RoomTwinActionResult;
        expect(recallRes.ok).toBe(true);
        expect(recallRes.code).toBe("SPATIAL_RECALL_HIT");
        expect(recallRes.message).toContain("desk_workbench");

        // Vault-lock redacts & blocks fail-closed
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc("roomTwin.snapshot", {})) as RoomTwinSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.objects).toEqual([]);
        expect(lockedSnap.twin.objectCount).toBe(0);
        const lockedMut = (await daemon.invokeRpc("roomTwin.erase", {
          wipeAll: true,
        })) as RoomTwinActionResult;
        expect(lockedMut.ok).toBe(false);
        expect(lockedMut.code).toBe("VAULT_LOCKED");

        await daemon.stop();
        activeDaemon = null;

        // Restart recovery proves persistence of sealed room-digital-twin.enc + config
        const daemon2 = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v93-e2e-headless-passphrase",
        });
        activeDaemon = daemon2;
        await daemon2.start();
        const afterRestart = (await daemon2.invokeRpc(
          "roomTwin.snapshot",
          {},
        )) as RoomTwinSnapshotView;
        expect(afterRestart.twin.enabled).toBe(true);
        expect(afterRestart.twin.objectCount).toBe(1);
        expect(afterRestart.objects[0]?.objectLabel).toBe("soldering iron");

        // 1-click Erase Room Twin wipes via 7-surface erasure with 0 residual rows
        const erased = (await daemon2.invokeRpc("roomTwin.erase", {
          wipeAll: true,
          reason: "headless-e2e-erase",
        })) as RoomTwinActionResult;
        expect(erased.ok).toBe(true);
        expect(erased.receiptVerified).toBe(true);
        expect(erased.purgedRows).toBe(1);
        expect(erased.residualRows).toBe(0);
        expect(erased.snapshot.twin.objectCount).toBe(0);
        return;
      }

      // ── Mode A: Live Built Electron 45 CDP Execution on 127.0.0.1 ──
      const cdpPort = await pickEphemeralLoopbackPort();
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_CACHE_HOME: xdgCache,
        ASTRA_NAVI_DATA_DIR: dataDir,
        ASTRA_NAVI_WORKSPACE: workspaceDir,
        ASTRA_NAVI_DAEMON_SOCKET: daemonSocket,
        ASTRA_NAVI_PASSPHRASE: "v93-e2e-live-electron-passphrase",
        ASTRA_NAVI_DOGFOOD_WORKBENCH: "1",
        ASTRA_NAVI_DISABLE_GPU_COMPOSITING: "1",
        ASTRA_NAVI_DISABLE_VOICE_BOOTSTRAP: "1",
        ELECTRON_ENABLE_LOGGING: "1",
      };
      delete childEnv["ELECTRON_RUN_AS_NODE"];

      const child = spawn(
        electronBin,
        [
          `--remote-debugging-port=${cdpPort}`,
          "--remote-debugging-address=127.0.0.1",
          "--no-sandbox",
          "--disable-gpu-sandbox",
          mainEntry,
        ],
        {
          cwd: REPO_ROOT,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeChildren.push(child);

      const stderrLines: string[] = [];
      child.stderr?.on("data", (buf: Buffer) => stderrLines.push(buf.toString("utf8")));

      const wbTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("workbench.html"),
        30_000,
      );
      if (!wbTarget.webSocketDebuggerUrl) {
        throw new Error("Missing workbench CDP websocket URL");
      }
      const wbCdp = await LoopbackCdpClient.connect(wbTarget.webSocketDebuggerUrl);

      try {
        await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.roomTwin &&
            document.getElementById('tab-room-twin') &&
            document.getElementById('panel-room-twin') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with 3D Room Twin & Stereo AR bridge",
        );

        await wbCdp.eval(`document.getElementById('tab-room-twin').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('panel-room-twin') &&
            !document.getElementById('panel-room-twin').hidden &&
            document.getElementById('room-twin-root') &&
            document.getElementById('rt-storage-badge')?.textContent?.includes('0 cold-boot writes') &&
            document.getElementById('rt-sbom-badge')?.textContent?.includes('0 Banned Hits') &&
            document.getElementById('rt-ar-hardware-badge')?.textContent?.includes('No XREAL Aura Attached')
          )`,
          15_000,
          "Room Twin panel rendered with 0 cold-boot writes, 0 SBOM hits, and honest XREAL Aura status",
        );
        expect(existsSync(sealedPath)).toBe(false);

        // 1. Enable Room Twin via live UI button
        await wbCdp.eval(`document.getElementById('rt-toggle-enabled-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('rt-enabled-badge')?.textContent?.includes('Room Twin: ON'))`,
          10_000,
          "Room Twin toggled ON",
        );

        // 2. Run live SBOM & MIT L2 SH Relighting diagnostic via UI
        await wbCdp.eval(`document.getElementById('rt-diagnostic-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('rt-diagnostic-line')?.textContent?.startsWith('PASS:') &&
            document.getElementById('rt-relight-latency-badge')?.textContent?.includes('p95') &&
            document.getElementById('rt-relight-license-badge')?.textContent?.includes('0 FLAME Hashes')
          )`,
          15_000,
          "Live SBOM & MIT L2 SH relighting diagnostic rendered PASS",
        );

        // 3. Ingest a real 3D object over the running daemon's local IPC socket, verify 0 plaintext on disk,
        //    then recall it through the live Workbench UI input & button!
        const ipc = new DaemonIpcClient({ socketPath: daemonSocket, dataDir });
        activeIpcClient = ipc;
        const seeded = (await ipc.call("roomTwin.upsertObservation", {
          objectLabel: "soldering iron",
          roomZone: "desk_workbench",
          bbox: { minX: 1.02, minY: 0.75, minZ: -0.46, maxX: 1.22, maxY: 0.81, maxZ: -0.38 },
          confidence: 0.96,
          engineSource: "clio",
        })) as RoomTwinActionResult;
        expect(seeded.ok).toBe(true);
        expect(existsSync(sealedPath)).toBe(true);
        const rawDisk = await readFile(sealedPath, "utf8");
        expect(rawDisk).not.toContain("soldering iron");
        expect(rawDisk).not.toContain("desk_workbench");

        await wbCdp.eval(`(() => {
          const inp = document.getElementById('rt-recall-query-input');
          inp.value = 'Where did I leave my soldering iron?';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('rt-recall-query-btn').click();
        })()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('rt-recall-output-line')?.textContent?.includes('soldering iron') &&
            document.getElementById('rt-recall-output-line')?.textContent?.includes('desk_workbench') &&
            document.getElementById('rt-objects-list')?.textContent?.includes('soldering iron') &&
            document.getElementById('rt-storage-badge')?.textContent?.includes('sealed')
          )`,
          15_000,
          "Live Workbench spatial recall returned encrypted 3D soldering iron location",
        );

        // 4. Click 1-click Erase Room Twin -> verify 7-surface erasure purges 1 row with residual=0
        await wbCdp.eval(`document.getElementById('rt-erase-all-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('wb-status')?.textContent?.includes('purged 1 row(s), residual=0') &&
            document.getElementById('rt-objects-list')?.textContent?.includes('0 3D semantic objects indexed')
          )`,
          15_000,
          "1-click Erase Room Twin completed 7-surface erasure with 0 residual rows",
        );

        expect(wbCdp.pageExceptions, `Workbench page exceptions: ${stderrLines.join("")}`).toEqual([]);
        expect(wbCdp.consoleErrors, `Workbench console errors: ${stderrLines.join("")}`).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(90_000),
  );
});

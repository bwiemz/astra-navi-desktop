import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  VisionVpiActionResult,
  VisionVpiSnapshotView,
} from "../../../src/shared/v73VisionVpiIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v7.3 Track 1 Dual-Mode Live Electron & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v73_deltavision_vpi.e2e.ts`).
 *
 * Exercises the mounted Workbench *Vision Scope & Taint* surface end-to-end:
 * - `#tab-vision-vpi`, `#panel-vision-vpi`, `#vision-scope-taint-root`
 * - `#vision-vpi-state-badge` (`idle` / `watching <= 1Hz` / `paused` / `game_mode_frozen_0fps`)
 * - `#vision-vpi-taint-badge` (`visionTainted: true` / `false`)
 * - `#vision-vpi-watch-btn`, `#vision-vpi-pause-btn`, `#vision-vpi-clear-taint-btn`, `#vision-vpi-selftest-btn`
 * - `#vision-vpi-anomalies-list` (DOM/a11y vs. OCR contrast-anomaly alerts)
 * - `#vision-vpi-quarantine-log` (dual-slot quarantined visual observation log)
 *
 * Supports BOTH:
 * - Live built Electron 45 CDP execution on `127.0.0.1`
 * - Forced offline headless daemon fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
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
      // Wait for Electron CDP listener
    }
    await pause(180);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for CDP target on port ${port}`);
}

const activeChildren: ChildProcess[] = [];
let activeDaemon: AstraDaemon | null = null;
let activeTmpRoot: string | null = null;

afterEach(async () => {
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

describe("Phase v7.3 Track 1 Dual-Mode E2E: Workbench Vision Scope & Taint + Delta-Vision VPI", () => {
  it(
    "[Tier 2][v7.3] exercises Workbench Vision Scope & Taint, Game-Mode 0-fps freeze, VPI quarantine, and Pause/Clear controls end-to-end",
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
      expect(workbenchPreloadSrc).toContain("vision-vpi:snapshot");
      expect(workbenchPreloadSrc).toContain("vision-vpi:set-watching");
      expect(workbenchPreloadSrc).toContain("vision-vpi:pause");
      expect(workbenchPreloadSrc).toContain("vision-vpi:clear-taint");
      expect(workbenchPreloadSrc).toContain("vision-vpi:set-game-mode");
      expect(workbenchPreloadSrc).toContain("vision-vpi:run-self-test");
      expect(workbenchHtml).toContain("tab-vision-vpi");
      expect(workbenchHtml).toContain("panel-vision-vpi");

      const tmpRoot = join(tmpdir(), `astra-v73-vision-vpi-e2e-${Date.now()}-${process.pid}`);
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

      // ── Mode B: Forced Offline Headless Daemon Fallback ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const config = new ConfigStore(join(dataDir, "config.json"));
        await config.load();
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          config,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v73-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const initial = (await daemon.invokeRpc("visionVpi.snapshot", {})) as VisionVpiSnapshotView;
        expect(initial.state).toBe("idle");
        expect(initial.stage0Grid).toBe("64x36");
        expect(initial.ambientMaxEdgePx).toBe(640);
        expect(initial.explicitMaxEdgePx).toBe(1280);

        // Arm continuous watching
        const armed = (await daemon.invokeRpc("visionVpi.setWatching", {
          enabled: true,
        })) as VisionVpiActionResult;
        expect(armed.ok).toBe(true);
        expect(armed.snapshot.state).toBe("watching");

        // Engage Game Mode -> strictly frozen at 0 fps / 0 MiB VLM VRAM
        const frozen = (await daemon.invokeRpc("visionVpi.setGameMode", {
          active: true,
          gameName: "Headless-3D-Soak",
        })) as VisionVpiActionResult;
        expect(frozen.ok).toBe(true);
        expect(frozen.snapshot.state).toBe("game_mode_frozen_0fps");
        expect(frozen.snapshot.gpuVisionFramesPerSec).toBe(0);
        expect(frozen.snapshot.estimatedVlmVramMiB).toBe(0);

        // Release Game Mode and run live VPI + Contrast-Anomaly self-test
        await daemon.invokeRpc("visionVpi.setGameMode", { active: false });
        const selfTest = (await daemon.invokeRpc("visionVpi.runSelfTest", {})) as VisionVpiActionResult;
        expect(selfTest.ok).toBe(true);
        expect(selfTest.snapshot.visionTainted).toBe(true);
        expect(selfTest.snapshot.brainVisionTainted).toBe(true);
        expect(selfTest.snapshot.shadowIfcVisionTainted).toBe(true);
        expect(selfTest.snapshot.recentAnomalies.length).toBeGreaterThanOrEqual(1);
        expect(selfTest.snapshot.quarantinedLog.length).toBeGreaterThanOrEqual(1);

        // Lock vault -> verify full telemetry redaction (0 summaries/OCR/anomalies leaked!)
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc("visionVpi.snapshot", {})) as VisionVpiSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.rollingSummaries).toEqual([]);
        expect(lockedSnap.quarantinedLog).toEqual([]);
        expect(lockedSnap.recentAnomalies).toEqual([]);
        expect(lockedSnap.visionTaintSource).toBeNull();
        const clearWhileLocked = (await daemon.invokeRpc("visionVpi.clearTaint", {})) as VisionVpiActionResult;
        expect(clearWhileLocked.ok).toBe(false);
        expect(clearWhileLocked.code).toBe("VAULT_LOCKED");

        // Unlock vault -> clear vision taint + pause cleanly
        daemon.setP6Locked(false);
        const cleared = (await daemon.invokeRpc("visionVpi.clearTaint", {})) as VisionVpiActionResult;
        expect(cleared.ok).toBe(true);
        expect(cleared.snapshot.visionTainted).toBe(false);

        const paused = (await daemon.invokeRpc("visionVpi.pause", {
          reason: "headless_e2e_done",
        })) as VisionVpiActionResult;
        expect(paused.ok).toBe(true);
        expect(paused.snapshot.state).toBe("paused");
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
        ASTRA_NAVI_PASSPHRASE: "v73-e2e-live-electron-passphrase",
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
        // Wait for Workbench ESM module hydration before clicking tab
        await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.visionVpi &&
            document.getElementById('tab-vision-vpi') &&
            document.getElementById('panel-vision-vpi') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Vision Scope & Taint bridge",
        );

        await wbCdp.eval(`document.getElementById('tab-vision-vpi').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('panel-vision-vpi') &&
            !document.getElementById('panel-vision-vpi').hidden &&
            document.getElementById('vision-scope-taint-root') &&
            document.getElementById('vision-vpi-state-badge') &&
            document.getElementById('vision-vpi-taint-badge') &&
            document.getElementById('vision-vpi-selftest-btn')
          )`,
          15_000,
          "Vision Scope & Taint panel rendered",
        );

        const initialSnap = await wbCdp.eval<VisionVpiSnapshotView>(
          `window.workbench.visionVpi.getSnapshot()`,
        );
        expect(initialSnap.state).toBe("idle");
        expect(initialSnap.ambientMaxEdgePx).toBe(640);
        expect(initialSnap.explicitMaxEdgePx).toBe(1280);

        // 1. Arm continuous watching via UI button
        await wbCdp.eval(`document.getElementById('vision-vpi-watch-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('vision-vpi-state-badge')?.dataset?.visionState === 'watching'`,
          10_000,
          "Vision state badge transitions to watching",
        );

        // 2. Engage Game Mode via live IPC and confirm UI reflects game_mode_frozen_0fps + 0 MiB
        const gmRes = await wbCdp.eval<VisionVpiActionResult>(
          `window.workbench.visionVpi.setGameMode(true, 'Electron-E2E-Game')`,
        );
        expect(gmRes.ok).toBe(true);
        expect(gmRes.snapshot.state).toBe("game_mode_frozen_0fps");
        expect(gmRes.snapshot.gpuVisionFramesPerSec).toBe(0);
        expect(gmRes.snapshot.estimatedVlmVramMiB).toBe(0);

        await wbCdp.eval(`document.getElementById('wb-refresh').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('vision-vpi-state-badge')?.dataset?.visionState === 'game_mode_frozen_0fps'`,
          10_000,
          "Vision state badge shows game_mode_frozen_0fps",
        );

        // 3. Exit Game Mode and click Run VPI & Game-Mode Self-Test button
        await wbCdp.eval(`window.workbench.visionVpi.setGameMode(false)`);
        await wbCdp.eval(`document.getElementById('vision-vpi-selftest-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('vision-vpi-taint-badge')?.dataset?.visionTainted === 'true' &&
            document.querySelector('[data-vpi-anomaly-kind="low_contrast"]') &&
            document.querySelector('[data-vpi-flagged="true"]')
          )`,
          15_000,
          "VPI self-test renders visionTainted=true, contrast anomaly alert, and quarantined log entry",
        );

        // 4. Click Clear Vision Taint button and verify clean reset
        await wbCdp.eval(`document.getElementById('vision-vpi-clear-taint-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('vision-vpi-taint-badge')?.dataset?.visionTainted === 'false'`,
          10_000,
          "Clear Vision Taint resets badge to false",
        );

        // 5. Click Pause Vision button and verify paused state
        await wbCdp.eval(`document.getElementById('vision-vpi-pause-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('vision-vpi-state-badge')?.dataset?.visionState === 'paused'`,
          10_000,
          "Pause Vision transitions badge to paused",
        );

        expect(wbCdp.pageExceptions, `Workbench page exceptions: ${stderrLines.join("")}`).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(90_000),
  );
});

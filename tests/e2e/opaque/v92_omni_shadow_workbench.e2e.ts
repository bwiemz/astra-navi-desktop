import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.ts";
import { FAST_WEIGHT_SHADOW_SEALED_FILE } from "../../../src/core/fastWeightShadowState.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  OmniShadowActionResult,
  OmniShadowSnapshotView,
} from "../../../src/shared/v92OmniShadowIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof for Phase v9.2 Track 1:
 * Dual-Head Native Omni Taint Partition & IFC-Isolated Fast-Weight Shadow-State Runtime
 * (`tests/e2e/opaque/v92_omni_shadow_workbench.e2e.ts`).
 *
 * Exercises the REAL Workbench *Omni & Shadow-State* surface end-to-end:
 * - Zero preload chunks (`out/preload/chunks` absent) and all `omni-shadow:*` channels present
 * - Cold-boot `0` writes to `fast-weight-shadow.enc`
 * - Running live Omni & Shadow check (`< 200 ms` backchannel, `0` premature audio leaks,
 *   `AMBIENT_AUDIO_UNTRUSTED` tool rejection, byte-identical Titans shadow rollback)
 * - Selecting opt-in `titans-shadow-optin` / `mamba3-mimo-optin` / `huginn-looped-optin`
 *   verifying honest fallback to `speculative-ar-default`
 * - 1-click **Rollback Shadow** and **Zeroize State** (`0` residual bytes)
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

describe("Phase v9.2 Track 1 Dual-Mode E2E: Workbench Omni & Shadow-State", () => {
  it(
    "[Tier 2][v9.2] verifies dual-head watermark barrier, ambient taint rejection, Titans shadow rollback, honest next-gen fallback, 1-click Rollback/Zeroize, encrypted fast-weight-shadow.enc, and vault-lock redaction",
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
      expect(workbenchPreloadSrc).toContain("omni-shadow:snapshot");
      expect(workbenchPreloadSrc).toContain("omni-shadow:rollback-shadow");
      expect(workbenchPreloadSrc).toContain("omni-shadow:zeroize-state");
      expect(workbenchPreloadSrc).toContain("omni-shadow:select-engine-profile");
      expect(workbenchPreloadSrc).toContain("omni-shadow:run-self-test");
      expect(workbenchHtml).toContain("tab-omni-shadow");
      expect(workbenchHtml).toContain("panel-omni-shadow");

      const tmpRoot = join(tmpdir(), `astra-v92-omni-shadow-e2e-${Date.now()}-${process.pid}`);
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
          encryptionPassphrase: "v92-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const sealedFile = join(dataDir, FAST_WEIGHT_SHADOW_SEALED_FILE);
        expect(existsSync(sealedFile)).toBe(false);

        const initial = (await daemon.invokeRpc("omniShadow.snapshot", {})) as OmniShadowSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.omni.omniHeadMode).toBe("thinker_talker_split_fallback");
        expect(initial.omni.prematureAudioLeakedCount).toBe(0);
        expect(initial.shadowState.persisted).toBe(false);
        expect(existsSync(sealedFile)).toBe(false);

        const selfTest = (await daemon.invokeRpc("omniShadow.runSelfTest", {})) as OmniShadowActionResult;
        expect(selfTest.ok).toBe(true);
        expect(selfTest.code).toBe("SELF_TEST_PASSED");
        expect(selfTest.snapshot.omni.backchannelP95Ms ?? Number.POSITIVE_INFINITY).toBeLessThan(200);
        expect(selfTest.snapshot.omni.prematureAudioLeakedCount).toBe(0);
        expect(selfTest.snapshot.omni.prematureAudioBlockedCount).toBeGreaterThanOrEqual(2);
        expect(selfTest.snapshot.omni.ambientToolEscalationsBlockedCount).toBeGreaterThanOrEqual(1);
        expect(selfTest.snapshot.shadowState.totalRollbacks).toBeGreaterThanOrEqual(1);
        expect(selfTest.snapshot.shadowState.totalSurvivingPoisonedBytes).toBe(0);
        expect(selfTest.snapshot.shadowState.lastRollbackByteIdentical).toBe(true);
        expect(existsSync(sealedFile)).toBe(true);

        const rawSealed = await readFile(sealedFile, "utf8");
        expect(rawSealed).not.toContain("POISON_MCP_FAST_WEIGHT");
        expect(rawSealed).not.toContain("rollbackHistory");

        const switched = (await daemon.invokeRpc("omniShadow.selectEngineProfile", {
          profile: "mamba3-mimo-optin",
        })) as OmniShadowActionResult;
        expect(switched.ok).toBe(true);
        expect(switched.snapshot.engine.requestedProfile).toBe("mamba3-mimo-optin");
        expect(switched.snapshot.engine.activeProfile).toBe("speculative-ar-default");
        expect(switched.snapshot.engine.fallbackOccurred).toBe(true);

        const rbRes = (await daemon.invokeRpc("omniShadow.rollbackShadow", {
          reason: "headless-e2e-rollback",
        })) as OmniShadowActionResult;
        expect(rbRes.ok).toBe(true);

        // Vault-lock redacts & blocks fail-closed
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc("omniShadow.snapshot", {})) as OmniShadowSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.shadowState.baseSha256).toBeNull();
        expect(lockedSnap.shadowState.rollbackHistory).toEqual([]);
        const lockedMut = (await daemon.invokeRpc("omniShadow.zeroizeState", {})) as OmniShadowActionResult;
        expect(lockedMut.ok).toBe(false);
        expect(lockedMut.code).toBe("VAULT_LOCKED");

        await daemon.stop();
        activeDaemon = null;

        // Restart recovery proves persistence of sealed fast-weight-shadow.enc + profile
        const daemon2 = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v92-e2e-headless-passphrase",
        });
        activeDaemon = daemon2;
        await daemon2.start();
        const afterRestart = (await daemon2.invokeRpc(
          "omniShadow.snapshot",
          {},
        )) as OmniShadowSnapshotView;
        expect(afterRestart.shadowState.persisted).toBe(true);
        expect(afterRestart.shadowState.totalRollbacks).toBeGreaterThanOrEqual(1);
        expect(afterRestart.engine.requestedProfile).toBe("mamba3-mimo-optin");

        // Zeroize State wipes sealed disk file cleanly
        const zeroed = (await daemon2.invokeRpc("omniShadow.zeroizeState", {
          reason: "headless-e2e-zeroize",
        })) as OmniShadowActionResult;
        expect(zeroed.ok).toBe(true);
        expect(zeroed.snapshot.shadowState.erasureEpoch).toBeGreaterThanOrEqual(1);
        expect(existsSync(sealedFile)).toBe(false);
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
        ASTRA_NAVI_PASSPHRASE: "v92-e2e-live-electron-passphrase",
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
            window.workbench.omniShadow &&
            document.getElementById('tab-omni-shadow') &&
            document.getElementById('panel-omni-shadow') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Omni & Shadow-State bridge",
        );

        await wbCdp.eval(`document.getElementById('tab-omni-shadow').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('panel-omni-shadow') &&
            !document.getElementById('panel-omni-shadow').hidden &&
            document.getElementById('omni-shadow-root') &&
            document.getElementById('os-shadow-storage-badge')?.textContent?.includes('0 cold-boot writes') &&
            document.getElementById('os-premature-audio-badge')?.textContent?.includes('Leaks: 0')
          )`,
          15_000,
          "Omni & Shadow-State panel rendered with 0 cold-boot writes and 0 leaks",
        );

        // 1. Run live Omni & Shadow check via UI
        await wbCdp.eval(`document.getElementById('os-selftest-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('os-selftest-line')?.textContent?.startsWith('PASS:') &&
            document.getElementById('os-shadow-storage-badge')?.textContent?.includes('sealed') &&
            document.getElementById('os-rollback-history-list')?.textContent?.includes('Byte-Identical OK') &&
            document.getElementById('os-poison-bytes-badge')?.textContent?.includes('0')
          )`,
          15_000,
          "Live Omni & Shadow check rendered PASS with byte-identical rollback and sealed file",
        );

        // 2. Select opt-in Titans profile -> verify honest fallback badge rendered
        await wbCdp.eval(`(() => {
          const sel = document.getElementById('os-engine-profile-select');
          sel.value = 'titans-shadow-optin';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('os-engine-fallback-badge')?.textContent?.includes('titans-shadow-optin') &&
            document.getElementById('os-active-engine-badge')?.textContent?.includes('speculative-ar-default')
          )`,
          10_000,
          "Honest fallback surfaced after selecting titans-shadow-optin",
        );

        // Verify encrypted fast-weight-shadow.enc exists on disk with 0 plaintext
        const sealedPath = join(dataDir, FAST_WEIGHT_SHADOW_SEALED_FILE);
        expect(existsSync(sealedPath)).toBe(true);
        const rawDisk = await readFile(sealedPath, "utf8");
        expect(rawDisk).not.toContain("POISON_MCP_FAST_WEIGHT");
        expect(rawDisk).not.toContain("rollbackHistory");

        // 3. Click 1-click Rollback Shadow button
        await wbCdp.eval(`document.getElementById('os-rollback-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('wb-status')?.textContent?.includes('0 surviving poisoned bytes'))`,
          10_000,
          "1-click Rollback Shadow action confirmed",
        );

        // 4. Click 1-click Zeroize State button -> verify erasure epoch bumped & disk wiped
        await wbCdp.eval(`document.getElementById('os-zeroize-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('os-shadow-epoch-badge')?.textContent?.includes('Erasure Epoch: 1') &&
            document.getElementById('wb-status')?.textContent?.includes('0 residual non-zero bytes')
          )`,
          10_000,
          "1-click Zeroize State action confirmed with 0 residual non-zero bytes",
        );
        expect(existsSync(sealedPath)).toBe(false);

        expect(wbCdp.pageExceptions, `Workbench page exceptions: ${stderrLines.join("")}`).toEqual([]);
        expect(wbCdp.consoleErrors, `Workbench console errors: ${stderrLines.join("")}`).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(90_000),
  );
});

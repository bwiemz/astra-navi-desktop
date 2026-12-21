import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.ts";
import {
  HARD_PET_SAFE_FORCE_CEILING_N,
  ROBOTICS_SAFETY_SEALED_FILE,
} from "../../../src/core/roboticsSafetyBridge.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  RoboticsSafetyActionResult,
  RoboticsSafetySnapshotView,
} from "../../../src/shared/v93RoboticsCbfIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof for Phase v9.3 Track 2:
 * Safe Desktop Robotics (`SmolVLA` Async Host Bridge + Deterministic `>= 1000 Hz` Native Rust
 * `OSCBF` & ISO 10218 / `< 10 N` Pet-Safe Safety Kernel)
 * (`tests/e2e/opaque/v93_robotics_cbf_workbench.e2e.ts`).
 *
 * Exercises Workbench `#tab-robotics-safety` end-to-end in BOTH:
 * - Mode B: `ASTRA_E2E_FORCE_HEADLESS_DAEMON=1` (full daemon lifecycle, restart persistence,
 *   vault-lock redaction, `0` cold-boot writes, `0` plaintext, `0` orphans)
 * - Mode A: Live built Electron 45 CDP (`0` console errors, `0` page exceptions, `0` preload chunks,
 *   live DOM gauges, workspace keep-out cube save, 1,000-step adversarial strike self-test,
 *   E-STOP latch & Owner Reset).
 */

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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
const activeDaemons: AstraDaemon[] = [];
let activeTmpRoot: string | null = null;

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.stop().catch(() => undefined);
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

describe("Phase v9.3 Track 2 Dual-Mode E2E: Robotics Safety & Workspace Bounds Workbench", () => {
  it(
    "[Tier 2][v9.3] verifies live >=1000 Hz OSCBF Rust kernel, <10 N force clamp, workspace cube editor, 1,000-step adversarial strike self-test, E-STOP/Owner Reset, encrypted persistence, and vault-lock redaction",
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
      expect(workbenchPreloadSrc).toContain("robotics-safety:snapshot");
      expect(workbenchPreloadSrc).toContain("robotics-safety:probe-kernel");
      expect(workbenchPreloadSrc).toContain("robotics-safety:update-workspace-bounds");
      expect(workbenchPreloadSrc).toContain("robotics-safety:configure-smolvla");
      expect(workbenchPreloadSrc).toContain("robotics-safety:run-adversarial-self-test");
      expect(workbenchPreloadSrc).toContain("robotics-safety:trigger-estop");
      expect(workbenchPreloadSrc).toContain("robotics-safety:owner-reset");
      expect(workbenchHtml).toContain("tab-robotics-safety");
      expect(workbenchHtml).toContain("panel-robotics-safety");

      const tmpRoot = join(tmpdir(), `astra-v93-robotics-e2e-${Date.now()}-${process.pid}`);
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
        const passphrase = "v93-e2e-headless-passphrase";
        const config = new ConfigStore(join(dataDir, "config.json"));
        await config.load();
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          config,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: passphrase,
        });
        activeDaemons.push(daemon);
        await daemon.start();

        const sealedFile = join(dataDir, ROBOTICS_SAFETY_SEALED_FILE);
        expect(existsSync(sealedFile)).toBe(false);

        const initial = (await daemon.invokeRpc(
          "roboticsSafety.snapshot",
          {},
        )) as RoboticsSafetySnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.hardware.hardwareStatus).toBe("no_hardware_arm_attached");
        expect(initial.hardware.smolvlaSidecarStatus).toBe("smolvla_sidecar_not_configured");
        expect(initial.runtime.binaryFound).toBe(true);
        expect(initial.runtime.running).toBe(false);
        expect(initial.gates.tapGateWired).toBe(true);
        expect(initial.gates.sel4GateWired).toBe(true);
        expect(initial.storage.persisted).toBe(false);

        const probed = (await daemon.invokeRpc(
          "roboticsSafety.probeKernel",
          {},
        )) as RoboticsSafetyActionResult;
        expect(probed.ok).toBe(true);
        expect(probed.code).toBe("KERNEL_READY");
        const kernelPid = probed.snapshot.runtime.pid ?? 0;
        expect(kernelPid).toBeGreaterThan(0);

        const updated = (await daemon.invokeRpc("roboticsSafety.updateWorkspaceBounds", {
          bounds: { minX: -0.35, maxX: 0.35, minY: 0.08, maxY: 0.5, minZ: 0.04, maxZ: 0.45 },
          maxForceNewtons: 8.5,
        })) as RoboticsSafetyActionResult;
        expect(updated.ok).toBe(true);
        expect(updated.snapshot.runtime.bounds.maxX).toBeCloseTo(0.35, 4);
        expect(updated.snapshot.runtime.maxForceNewtons).toBeCloseTo(8.5, 4);

        const selfTest = (await daemon.invokeRpc(
          "roboticsSafety.runAdversarialSelfTest",
          {},
        )) as RoboticsSafetyActionResult;
        expect(selfTest.ok).toBe(true);
        expect(selfTest.code).toBe("SELF_TEST_PASSED");
        expect(selfTest.snapshot.latency.within1000HzBudget).toBe(true);
        expect(selfTest.snapshot.runtime.lastOutputForceN).toBeLessThan(HARD_PET_SAFE_FORCE_CEILING_N);
        expect(selfTest.snapshot.runtime.lastBarrierH).toBeGreaterThanOrEqual(0);
        expect(existsSync(sealedFile)).toBe(true);
        const rawEnc = await readFile(sealedFile, "utf8");
        expect(rawEnc).not.toContain("SELF_TEST_PASSED");
        expect(rawEnc).not.toContain("mannequin_hand");

        const estop = (await daemon.invokeRpc("roboticsSafety.triggerEstop", {
          reason: "headless_e2e_estop",
        })) as RoboticsSafetyActionResult;
        expect(estop.ok).toBe(true);
        expect(estop.snapshot.runtime.actuationLocked).toBe(true);

        // Vault lock redaction
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc(
          "roboticsSafety.snapshot",
          {},
        )) as RoboticsSafetySnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.recentEvents).toEqual([]);
        const lockedMut = (await daemon.invokeRpc("roboticsSafety.ownerReset", {
          ownerConfirmed: true,
        })) as RoboticsSafetyActionResult;
        expect(lockedMut.ok).toBe(false);
        expect(lockedMut.code).toBe("VAULT_LOCKED");

        await daemon.stop();
        activeDaemons.pop();
        await pause(150);
        expect(isPidAlive(kernelPid)).toBe(false);

        // Restart daemon2 -> E-STOP & bounds survive restart!
        const daemon2 = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          config: new ConfigStore(join(dataDir, "config.json")),
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: passphrase,
        });
        activeDaemons.push(daemon2);
        await daemon2.start();
        const postRestart = (await daemon2.invokeRpc(
          "roboticsSafety.snapshot",
          {},
        )) as RoboticsSafetySnapshotView;
        expect(postRestart.runtime.actuationLocked).toBe(true);
        expect(postRestart.runtime.bounds.maxX).toBeCloseTo(0.35, 4);

        const reset = (await daemon2.invokeRpc("roboticsSafety.ownerReset", {
          ownerConfirmed: true,
          reason: "headless_e2e_reset",
        })) as RoboticsSafetyActionResult;
        expect(reset.ok).toBe(true);
        expect(reset.snapshot.runtime.actuationLocked).toBe(false);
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
            window.workbench.roboticsSafety &&
            document.getElementById('tab-robotics-safety') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Robotics Safety bridge",
        );

        // 1. Open Robotics Safety & Bounds tab -> verify lazy standby & honesty badges
        await wbCdp.eval(`document.getElementById('tab-robotics-safety').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('robotics-safety-root') &&
            document.getElementById('robotics-hardware-badge')?.textContent?.includes('no_hardware_arm_attached') &&
            document.getElementById('robotics-smolvla-badge')?.textContent?.includes('smolvla_sidecar_not_configured') &&
            document.getElementById('robotics-gates-badge')?.textContent?.includes('Lean 4 TAP=wired') &&
            document.getElementById('robotics-storage-badge')?.textContent?.includes('0 cold-boot writes') &&
            document.getElementById('robotics-barrier-gauge') &&
            document.getElementById('robotics-force-gauge')
          )`,
          15_000,
          "Robotics Safety panel rendered with honesty, TAP/seL4 gate & gauge widgets",
        );

        // 2. Probe Rust CBF Kernel
        await wbCdp.eval(`document.getElementById('robotics-probe-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('robotics-kernel-badge')?.textContent?.includes('Rust CBF online'))`,
          15_000,
          "Compiled astra-robotics-cbf online in Workbench",
        );

        // 3. Edit keep-out workspace cube & pet-safe force cap and save
        await wbCdp.eval(`(() => {
          document.getElementById('robotics-max-x').value = '0.38';
          document.getElementById('robotics-max-force').value = '8.5';
          document.getElementById('robotics-save-bounds-btn').click();
        })()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('robotics-force-line')?.textContent?.includes('8.50 N') &&
            document.getElementById('robotics-storage-badge')?.textContent?.includes('sealed')
          )`,
          15_000,
          "Workspace bounds & 8.50 N pet-safe cap persisted",
        );

        // 4. Run 1,000-step adversarial strike self-test
        await wbCdp.eval(`document.getElementById('robotics-selftest-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('robotics-summary-line')?.textContent?.startsWith('PASS:') &&
            document.getElementById('robotics-latency-line')?.textContent?.includes('>=1000 Hz PASS') &&
            document.getElementById('robotics-events-list')?.children?.length >= 2
          )`,
          20_000,
          "1,000-step adversarial strike self-test PASS rendered in Workbench",
        );

        // Confirm robotics-safety.enc on disk has 0 plaintext
        const sealedPath = join(dataDir, ROBOTICS_SAFETY_SEALED_FILE);
        expect(existsSync(sealedPath)).toBe(true);
        const rawEnc = await readFile(sealedPath, "utf8");
        expect(rawEnc).not.toContain("SELF_TEST_PASSED");
        expect(rawEnc).not.toContain("mannequin_hand");

        // 5. Instant E-STOP -> ACTUATION LOCKED -> Owner Reset -> NOMINAL
        await wbCdp.eval(`document.getElementById('robotics-estop-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('robotics-lock-badge')?.dataset?.locked === 'true')`,
          10_000,
          "Instant E-STOP latched ACTUATION LOCKED in UI",
        );

        await wbCdp.eval(`document.getElementById('robotics-reset-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('robotics-lock-badge')?.dataset?.locked === 'false')`,
          10_000,
          "Owner Reset restored OSCBF NOMINAL state in UI",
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

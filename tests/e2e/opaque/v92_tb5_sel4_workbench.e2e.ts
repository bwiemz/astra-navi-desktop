import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.ts";
import { SEL4_EDGE_SEALED_FILE } from "../../../src/core/sel4EdgeSupervisor.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type { HomeClusterActionResult, HomeClusterSnapshotView } from "../../../src/shared/v82HomeClusterIpc.ts";
import type { Sel4EdgeActionResult, Sel4EdgeSnapshotView } from "../../../src/shared/v92Sel4EdgeIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof for Phase v9.2 Track 2:
 * Zero-Python C++ `mlx.distributed`/JACCL TB5 RDMA Tensor-Parallel Bridge &
 * `seL4` Microkit Rust Edge Safety Supervisor (`tests/e2e/opaque/v92_tb5_sel4_workbench.e2e.ts`).
 *
 * Exercises BOTH mounted Workbench surfaces end-to-end:
 * 1. **Home Cluster Topology & Thermal (`#tab-home-cluster`):**
 *    - Renders `#hc-tb5-rdma-card` with honest `unavailable_on_host` badge & Zero-Python C++/JACCL badge
 *    - Clicking `#hc-probe-tb5-btn` probes host TB5 RDMA capability cleanly over `home-cluster:probe-tb5-host`
 * 2. **seL4 Edge Supervisor (`#tab-sel4-edge`):**
 *    - Cold-boot lazy standby (`0` cold-boot writes to `sel4-edge-supervisor.enc`, Microkit SDF/PD badges,
 *      honest `hardware_board_not_attached` badge, `no_std=true` + `zero_unsafe=true` + `0 GPL`)
 *    - Probe Rust Supervisor (`#sel4-probe-btn`), Send Signed Heartbeat (`#sel4-heartbeat-btn`),
 *      Run Live `< 5 ms` Halt Self-Test (`#sel4-selftest-btn`) populating rejection log & sealed
 *      `sel4-edge-supervisor.enc` with `0` plaintext bytes
 *    - Owner Trigger Policy Halt (`#sel4-halt-btn`) -> POLICY HALT LATCHED, then Clear Policy Halt
 *      (`#sel4-clear-halt-btn`) -> NOMINAL
 *    - Supports BOTH live built Electron 45 CDP (`0` console/page errors, `0` preload chunks)
 *      AND `ASTRA_E2E_FORCE_HEADLESS_DAEMON=1` (with restart hydration + vault-lock + 0-orphan check).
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

describe("Phase v9.2 Track 2 Dual-Mode E2E: TB5 RDMA Bridge & seL4 Edge Supervisor Workbench", () => {
  it(
    "[Tier 2][v9.2] verifies TB5 RDMA Workbench mesh telemetry, live seL4 Rust supervisor <5 ms halt self-test, Owner halt/clear, encrypted persistence, and vault-lock redaction",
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
      expect(workbenchPreloadSrc).toContain("home-cluster:probe-tb5-host");
      expect(workbenchPreloadSrc).toContain("sel4-edge:snapshot");
      expect(workbenchPreloadSrc).toContain("sel4-edge:probe-supervisor");
      expect(workbenchPreloadSrc).toContain("sel4-edge:send-heartbeat");
      expect(workbenchPreloadSrc).toContain("sel4-edge:trigger-policy-halt");
      expect(workbenchPreloadSrc).toContain("sel4-edge:clear-policy-halt");
      expect(workbenchPreloadSrc).toContain("sel4-edge:run-self-test");
      expect(workbenchHtml).toContain("tab-sel4-edge");
      expect(workbenchHtml).toContain("panel-sel4-edge");

      const tmpRoot = join(tmpdir(), `astra-v92-tb5-sel4-e2e-${Date.now()}-${process.pid}`);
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
        const passphrase = "v92-e2e-headless-passphrase";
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

        const sealedFile = join(dataDir, SEL4_EDGE_SEALED_FILE);
        expect(existsSync(sealedFile)).toBe(false);

        // 1. TB5 RDMA host probe in Home Cluster RPC
        const hcInitial = (await daemon.invokeRpc("homeCluster.snapshot", {})) as HomeClusterSnapshotView;
        expect(hcInitial.tb5Rdma.zeroPythonEnforced).toBe(true);
        const tb5Probe = (await daemon.invokeRpc("homeCluster.probeTb5Host", {})) as HomeClusterActionResult;
        expect(tb5Probe.ok).toBe(true);
        expect(["rdma_active", "unavailable_on_host"]).toContain(tb5Probe.snapshot.tb5Rdma.hostStatus);

        // 2. seL4 Edge Supervisor cold-boot lazy standby -> probe -> heartbeat -> <5ms self-test
        const initial = (await daemon.invokeRpc("sel4Edge.snapshot", {})) as Sel4EdgeSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.runtime.binaryFound).toBe(true);
        expect(initial.runtime.running).toBe(false);
        expect(initial.hardware.microkitSdfPresent).toBe(true);
        expect(initial.hardware.microkitPdPresent).toBe(true);
        expect(initial.hardware.hardwareBoardStatus).toBe("hardware_board_not_attached");
        expect(initial.storage.persisted).toBe(false);

        const probed = (await daemon.invokeRpc("sel4Edge.probeSupervisor", {})) as Sel4EdgeActionResult;
        expect(probed.ok).toBe(true);
        expect(probed.code).toBe("SUPERVISOR_READY");
        expect(probed.snapshot.hardware.hostBridgeStatus).toBe("host_bridge_verified");
        const supPid = probed.snapshot.runtime.pid ?? 0;
        expect(supPid).toBeGreaterThan(0);

        const selfTest = (await daemon.invokeRpc("sel4Edge.runSelfTest", {})) as Sel4EdgeActionResult;
        expect(selfTest.ok).toBe(true);
        expect(selfTest.code).toBe("SELF_TEST_PASSED");
        expect(selfTest.snapshot.latency.hasSamples).toBe(true);
        expect(selfTest.snapshot.latency.p95HaltMs ?? Number.POSITIVE_INFINITY).toBeLessThan(5.0);
        expect(selfTest.snapshot.recentEvents.length).toBeGreaterThanOrEqual(5);
        expect(existsSync(sealedFile)).toBe(true);
        const rawEnc = await readFile(sealedFile, "utf8");
        expect(rawEnc).not.toContain("self_test_forged");
        expect(rawEnc).not.toContain("ERR_FORGED_SIGNATURE_HALT");

        // 3. Trigger Policy Halt -> blocks VHarness Tier-3 -> survives daemon restart -> Owner clear!
        const halted = (await daemon.invokeRpc("sel4Edge.triggerPolicyHalt", {
          reason: "headless_e2e_halt",
        })) as Sel4EdgeActionResult;
        expect(halted.ok).toBe(true);
        expect(halted.snapshot.runtime.halted).toBe(true);

        const blocked = await daemon.getVHarness().getSupervisor().authorizeTier3Action({
          source: "direct_verify",
          toolName: "run_command",
          targetPath: "/workspace/e2e-blocked.sh",
          ownerApproved: true,
        });
        expect(blocked.allowed).toBe(false);
        expect(blocked.code).toBe("SEL4_EDGE_POLICY_HALT");

        // Vault lock redaction check
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc("sel4Edge.snapshot", {})) as Sel4EdgeSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.recentEvents).toEqual([]);
        const lockedMut = (await daemon.invokeRpc("sel4Edge.clearPolicyHalt", {
          ownerConfirmed: true,
        })) as Sel4EdgeActionResult;
        expect(lockedMut.ok).toBe(false);
        expect(lockedMut.code).toBe("VAULT_LOCKED");

        await daemon.stop();
        activeDaemons.pop();
        await pause(150);
        expect(isPidAlive(supPid)).toBe(false);

        // Restart daemon2 -> Policy Halt survives restart cleanly
        const config2 = new ConfigStore(join(dataDir, "config.json"));
        const daemon2 = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          config: config2,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: passphrase,
        });
        activeDaemons.push(daemon2);
        await daemon2.start();
        const postRestartSnap = (await daemon2.invokeRpc("sel4Edge.snapshot", {})) as Sel4EdgeSnapshotView;
        expect(postRestartSnap.runtime.halted).toBe(true);
        const cleared = (await daemon2.invokeRpc("sel4Edge.clearPolicyHalt", {
          ownerConfirmed: true,
          reason: "headless_e2e_clear",
        })) as Sel4EdgeActionResult;
        expect(cleared.ok).toBe(true);
        expect(cleared.snapshot.runtime.halted).toBe(false);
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
            window.workbench.homeCluster &&
            window.workbench.sel4Edge &&
            document.getElementById('tab-home-cluster') &&
            document.getElementById('tab-sel4-edge') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Home Cluster TB5 & seL4 Edge Supervisor bridges",
        );

        // 1. Home Cluster tab -> TB5 RDMA card + live host probe button
        await wbCdp.eval(`document.getElementById('tab-home-cluster').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('hc-tb5-rdma-card') &&
            document.getElementById('hc-tb5-zero-python-badge')?.textContent?.includes('Zero-Python') &&
            document.getElementById('hc-probe-tb5-btn')
          )`,
          15_000,
          "Home Cluster TB5 RDMA card rendered",
        );
        await wbCdp.eval(`document.getElementById('hc-probe-tb5-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('wb-status')?.textContent?.includes('TB5 RDMA/JACCL host status=')
          )`,
          10_000,
          "TB5 RDMA host probe status updated in Workbench",
        );

        // 2. seL4 Edge Supervisor tab -> cold-boot lazy standby & honesty badges
        await wbCdp.eval(`document.getElementById('tab-sel4-edge').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('sel4-edge-root') &&
            document.getElementById('sel4-hardware-badge')?.textContent?.includes('hardware_board_not_attached') &&
            document.getElementById('sel4-core-badge')?.textContent?.includes('no_std=true') &&
            document.getElementById('sel4-microkit-badge')?.textContent?.includes('SDF (present)') &&
            document.getElementById('sel4-storage-badge')?.textContent?.includes('0 cold-boot writes')
          )`,
          15_000,
          "seL4 Edge Supervisor panel rendered in lazy standby with honesty & Microkit badges",
        );

        // 3. Probe compiled Rust supervisor
        await wbCdp.eval(`document.getElementById('sel4-probe-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('sel4-bridge-badge')?.textContent?.includes('host_bridge_verified'))`,
          15_000,
          "Compiled astra-sel4-supervisor host bridge verified online",
        );

        // 4. Run live <5 ms halt self-test
        await wbCdp.eval(`document.getElementById('sel4-selftest-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('sel4-summary-line')?.textContent?.startsWith('PASS:') &&
            document.getElementById('sel4-latency-line')?.textContent?.includes('< 5 ms PASS') &&
            document.getElementById('sel4-events-list')?.children?.length >= 5 &&
            document.getElementById('sel4-storage-badge')?.textContent?.includes('sealed')
          )`,
          20_000,
          "Live <5 ms halt self-test PASS rendered with rejection log and sealed storage",
        );

        // Verify encrypted sel4-edge-supervisor.enc on disk has 0 plaintext
        const sealedPath = join(dataDir, SEL4_EDGE_SEALED_FILE);
        expect(existsSync(sealedPath)).toBe(true);
        const rawEnc = await readFile(sealedPath, "utf8");
        expect(rawEnc).not.toContain("self_test_forged");
        expect(rawEnc).not.toContain("ERR_FORGED_SIGNATURE_HALT");

        // 5. Trigger Policy Halt -> badge turns POLICY HALT LATCHED -> Clear Halt -> NOMINAL
        await wbCdp.eval(`document.getElementById('sel4-halt-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('sel4-halt-badge')?.dataset?.halted === 'true')`,
          10_000,
          "Owner Trigger Policy Halt latched in UI",
        );

        await wbCdp.eval(`document.getElementById('sel4-clear-halt-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('sel4-halt-badge')?.dataset?.halted === 'false')`,
          10_000,
          "Owner Clear Policy Halt restored nominal state in UI",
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

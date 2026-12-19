import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/core/config.ts";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import type { HomeClusterActionResult, HomeClusterSnapshotView } from "../../src/shared/v82HomeClusterIpc.ts";
import { testLimit } from "../helpers/testLimit.ts";
import { REPO_ROOT } from "./helpers/contractProbe.ts";

/**
 * Roadmap v8 Phase `v8.2` Track 2 Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof
 * (`tests/e2e/v82_home_cluster_workbench.e2e.ts`).
 *
 * Exercises the mounted Workbench *Home Cluster Topology & Thermal* surface end-to-end:
 * - `#tab-home-cluster`, `#panel-home-cluster`, `#home-cluster-root`
 * - `#hc-pqc-badge`, `#hc-start-ring-btn`, `#hc-run-ring-btn`, `#hc-drop-failover-btn`,
 *   `#hc-selftest-btn`, `#hc-byo-exo-bundle-btn`, `#hc-teardown-btn`
 * - Per-node topology cards (`#hc-node-card-*`), DER pin badges (`#hc-node-pin-badge-*`),
 *   VRAM/thermal/failover gauges, circuit-breaker badge (`#hc-node-circuit-*`), Halda plan,
 *   local SQLite failover checkpoint status (`cluster-failover.enc`).
 *
 * Supports BOTH:
 * - Mode A: Live built Electron 45 CDP execution on `127.0.0.1`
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
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (err: Error) => void }>();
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
        res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "CDP evaluate exception",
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

describe("Phase v8.2 Track 2 Dual-Mode E2E: Workbench Home Cluster Topology & Thermal (prima.cpp PRP + rpc-server PQC mTLS + <2s Failover)", () => {
  it(
    "[Tier 2][v8.2] exercises Workbench Home Cluster Topology & Thermal, X25519MLKEM768 pinned-mTLS ring, <2s SQLite drop failover, circuit-breaker quarantine, and exo refusal end-to-end",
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
      expect(workbenchPreloadSrc).toContain("home-cluster:snapshot");
      expect(workbenchPreloadSrc).toContain("home-cluster:start-loopback-ring");
      expect(workbenchPreloadSrc).toContain("home-cluster:run-ring-inference");
      expect(workbenchPreloadSrc).toContain("home-cluster:simulate-drop-failover");
      expect(workbenchPreloadSrc).toContain("home-cluster:record-thermal-event");
      expect(workbenchPreloadSrc).toContain("home-cluster:reset-circuit");
      expect(workbenchPreloadSrc).toContain("home-cluster:register-byo-endpoint");
      expect(workbenchPreloadSrc).toContain("home-cluster:run-self-test");
      expect(workbenchHtml).toContain("tab-home-cluster");
      expect(workbenchHtml).toContain("panel-home-cluster");

      const tmpRoot = join(tmpdir(), `astra-v82-home-cluster-e2e-${Date.now()}-${process.pid}`);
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
          encryptionPassphrase: "v82-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        // 1. Cold boot: 0 writes before any action
        const initial = (await daemon.invokeRpc("homeCluster.snapshot", {})) as HomeClusterSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.requiredGroup).toBe("X25519MLKEM768");
        expect(initial.runtimePqcSupported).toBe(true);
        expect(initial.ringActive).toBe(false);
        expect(initial.checkpoint.persisted).toBe(false);

        // 2. Start 3-node loopback PRP ring + 1 rpc-server tunnel
        const started = (await daemon.invokeRpc("homeCluster.startLoopbackRing", {})) as HomeClusterActionResult;
        expect(started.ok).toBe(true);
        expect(started.snapshot.ringActive).toBe(true);
        expect(started.snapshot.nodes).toHaveLength(4);
        expect(started.snapshot.halda?.ok).toBe(true);
        expect(started.snapshot.nodes.find((n) => n.backend === "llama_cpp_rpc")?.negotiatedGroup).toBe(
          "X25519MLKEM768",
        );

        // 3. Run pipelined-ring pass over X25519MLKEM768 DER-pinned mTLS
        const ringPass = (await daemon.invokeRpc("homeCluster.runRingInference", {
          prompt: "Headless E2E ring check",
        })) as HomeClusterActionResult;
        expect(ringPass.ok).toBe(true);
        expect(ringPass.snapshot.lastRing?.allPqc).toBe(true);
        expect(ringPass.snapshot.lastRing?.allPinned).toBe(true);
        expect(ringPass.snapshot.lastRing?.stages).toBe(3);

        // 4. Mid-generation TCP RST cable-pull drill -> < 2.0 s local SQLite failover, 0 corrupted, 0 MCP10 violations
        const drill = (await daemon.invokeRpc("homeCluster.simulateDropFailover", {
          nodeId: "prima-node-2",
        })) as HomeClusterActionResult;
        expect(drill.ok).toBe(true);
        expect(drill.snapshot.lastFailover?.executedOn).toBe("local_fallback");
        expect(drill.snapshot.lastFailover?.withinTarget).toBe(true);
        expect(drill.snapshot.lastFailover?.corruptedToolCalls).toBe(0);
        expect(drill.snapshot.lastFailover?.mcp10Violations).toBe(0);
        expect(drill.snapshot.checkpoint.persisted).toBe(true);

        // 5. Thermal circuit breaker trips on 3rd event in 1 hour (> 2)
        await daemon.invokeRpc("homeCluster.recordThermalEvent", { nodeId: "prima-node-2" });
        const tripped = (await daemon.invokeRpc("homeCluster.recordThermalEvent", {
          nodeId: "prima-node-2",
        })) as HomeClusterActionResult;
        expect(tripped.code).toBe("CIRCUIT_OPENED");
        expect(tripped.snapshot.nodes.find((n) => n.id === "prima-node-2")?.circuitState).toBe(
          "quarantined_circuit_open",
        );

        // 6. exo bundle/spawn refused fail-closed + security self-test passes
        const exoRefused = (await daemon.invokeRpc("homeCluster.registerByoEndpoint", {
          kind: "exo_byo",
          id: "exo-bad",
          bundled: true,
          command: "python3 -m exo",
          endpoint: "https://192.168.1.40:52415",
          expectedServerCertSha256: "0".repeat(64),
        })) as HomeClusterActionResult;
        expect(exoRefused.ok).toBe(false);
        expect(exoRefused.code).toBe("EXO_BUNDLE_REFUSED");

        const selfTest = (await daemon.invokeRpc("homeCluster.runSelfTest", {})) as HomeClusterActionResult;
        expect(selfTest.ok).toBe(true);
        expect(selfTest.code).toBe("SELF_TEST_PASSED");

        // 7. Vault lock redacts cluster topology & refuses probes
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc("homeCluster.snapshot", {})) as HomeClusterSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.nodes).toEqual([]);
        expect(lockedSnap.lastFailover).toBeNull();
        const lockedProbe = (await daemon.invokeRpc("homeCluster.runSelfTest", {})) as HomeClusterActionResult;
        expect(lockedProbe.ok).toBe(false);
        expect(lockedProbe.code).toBe("VAULT_LOCKED");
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
        ASTRA_NAVI_PASSPHRASE: "v82-e2e-live-electron-passphrase",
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
            document.getElementById('tab-home-cluster') &&
            document.getElementById('panel-home-cluster') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Home Cluster Topology & Thermal bridge",
        );

        await wbCdp.eval(`document.getElementById('tab-home-cluster').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('panel-home-cluster') &&
            !document.getElementById('panel-home-cluster').hidden &&
            document.getElementById('home-cluster-root') &&
            document.getElementById('hc-pqc-badge')?.dataset?.requiredGroup === 'X25519MLKEM768' &&
            document.getElementById('hc-start-ring-btn')
          )`,
          15_000,
          "Home Cluster Topology & Thermal panel rendered",
        );

        // 1. Start 3-node loopback PRP ring + 1 rpc-server node
        await wbCdp.eval(`document.getElementById('hc-start-ring-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('hc-node-card-prima-node-1') &&
            document.getElementById('hc-node-card-prima-node-2') &&
            document.getElementById('hc-node-card-prima-node-3') &&
            document.getElementById('hc-node-card-rpc-node-1') &&
            document.getElementById('hc-halda-plan')?.dataset?.planOk === 'true'
          )`,
          15_000,
          "3 PRP nodes + 1 rpc-server node + valid Halda plan rendered",
        );

        // 2. Run pipelined-ring inference over X25519MLKEM768 DER-pinned mTLS
        await wbCdp.eval(`document.getElementById('hc-run-ring-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('hc-ring-result')?.dataset?.allPqc === 'true' &&
           document.getElementById('hc-ring-result')?.dataset?.ringOk === 'true'`,
          15_000,
          "Ring inference completed with allPqc=true",
        );

        // 3. Cable-pull drill (TCP RST mid-generation) -> <2s SQLite failover, 0 corrupted, 0 MCP10 violations
        await wbCdp.eval(`document.getElementById('hc-drop-failover-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('hc-failover-result')?.dataset?.executedOn === 'local_fallback' &&
           document.getElementById('hc-failover-result')?.dataset?.withinTarget === 'true' &&
           document.getElementById('hc-failover-result')?.dataset?.corrupted === '0' &&
           document.getElementById('hc-failover-result')?.dataset?.mcp10 === '0' &&
           document.getElementById('hc-checkpoint-status')?.dataset?.persisted === 'true'`,
          15_000,
          "Mid-generation TCP RST failover < 2.0 s + sealed SQLite checkpoint confirmed",
        );

        // 4. Two thermal events on prima-node-2 (3rd total event within 1 hour) open quarantined_circuit_open
        await wbCdp.eval(`document.getElementById('hc-thermal-btn-prima-node-2').click()`);
        await pause(250);
        await wbCdp.eval(`document.getElementById('hc-thermal-btn-prima-node-2').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('hc-node-circuit-prima-node-2')?.dataset?.circuitState === 'quarantined_circuit_open'`,
          15_000,
          "Node circuit breaker transitions to quarantined_circuit_open on >2 events/hr",
        );

        // 5. exo bundle/spawn refusal + security self-test PASS
        await wbCdp.eval(`document.getElementById('hc-byo-exo-bundle-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('wb-status')?.textContent?.includes('EXO_BUNDLE_REFUSED')`,
          10_000,
          "exo bundle/spawn refusal surfaced in UI status",
        );

        await wbCdp.eval(`document.getElementById('hc-selftest-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('hc-selftest-result')?.textContent?.startsWith('PASS:')`,
          15_000,
          "Security self-test PASS rendered in UI",
        );

        // 6. Clean teardown
        await wbCdp.eval(`document.getElementById('hc-teardown-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `!document.getElementById('hc-node-card-prima-node-1')`,
          10_000,
          "Loopback ring torn down cleanly",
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

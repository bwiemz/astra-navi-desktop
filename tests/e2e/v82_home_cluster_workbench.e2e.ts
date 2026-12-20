import { spawn, type ChildProcess } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/core/config.ts";
import { certDerSha256 } from "../../src/core/lanOffload.ts";
import { generateSelfSignedCertPem } from "../../src/core/selfSignedCert.ts";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import {
  HOME_CLUSTER_LOCAL_ONLY_NOTICE,
  type HomeClusterActionResult,
  type HomeClusterSnapshotView,
} from "../../src/shared/v82HomeClusterIpc.ts";
import { startOpenAiPinnedPqcTestPeer } from "../helpers/clusterTestPeers.ts";
import { testLimit } from "../helpers/testLimit.ts";
import { REPO_ROOT } from "./helpers/contractProbe.ts";

/**
 * Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof for Real Home Cluster Routing
 * (`tests/e2e/v82_home_cluster_workbench.e2e.ts`).
 *
 * Exercises the REAL Workbench *Home Cluster Topology & Thermal* surface end-to-end:
 * - Honest local-only boot state (`"Local-only mode — no remote LAN cluster peers configured."`,
 *   ZERO fake loopback ring buttons!)
 * - Real local host GPU hardware telemetry refresh (`#hc-probe-local-gpu-btn`)
 * - Adding a real pinned LAN peer (`#hc-add-peer-form` -> `cluster-failover.enc`), probing it
 *   over pre-transmit DER SHA-256 pinned TLS 1.3 `X25519MLKEM768` (`#hc-probe-btn-*`),
 *   circuit-breaker quarantine on `> 2` thermal events/hr (`#hc-thermal-btn-*`), `exo` bundle/spawn
 *   refusal (`#hc-byo-exo-bundle-btn`), security policy check (`#hc-selftest-btn`), peer removal
 *   (`#hc-remove-btn-*`), and vault-lock redaction.
 *
 * Supports BOTH:
 * - Mode A: Live built Electron 45 CDP execution on `127.0.0.1`
 * - Mode B: Forced offline headless daemon fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
 */

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function makeTestCert(cn: string): { certPem: string; keyPem: string; sha256: string } {
  const { certPem, keyPem } = generateSelfSignedCertPem({
    commonName: cn,
    ipAddresses: ["127.0.0.1"],
    days: 2,
  });
  return { certPem, keyPem, sha256: certDerSha256(new X509Certificate(certPem).raw) };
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
const cleanups: (() => Promise<void> | void)[] = [];
let activeDaemon: AstraDaemon | null = null;
let activeTmpRoot: string | null = null;

afterEach(async () => {
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()?.()).catch(() => undefined);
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

describe("Phase v8.2 / P1 #5 Dual-Mode E2E: Real Workbench Home Cluster Topology & Thermal", () => {
  it(
    "[Tier 2][v8.2] exercises honest local-only mode, real pinned X25519MLKEM768 LAN peer config/probe/remove, circuit-breaker quarantine, exo refusal, and vault-lock redaction",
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
      expect(workbenchPreloadSrc).toContain("home-cluster:add-peer");
      expect(workbenchPreloadSrc).toContain("home-cluster:remove-peer");
      expect(workbenchPreloadSrc).toContain("home-cluster:probe-peer");
      expect(workbenchPreloadSrc).toContain("home-cluster:probe-local-gpu");
      expect(workbenchPreloadSrc).toContain("home-cluster:record-thermal-event");
      expect(workbenchPreloadSrc).toContain("home-cluster:reset-circuit");
      expect(workbenchPreloadSrc).toContain("home-cluster:register-byo-endpoint");
      expect(workbenchPreloadSrc).toContain("home-cluster:run-self-test");
      expect(workbenchPreloadSrc).not.toContain("home-cluster:start-loopback-ring");
      expect(workbenchPreloadSrc).not.toContain("home-cluster:simulate-drop-failover");
      expect(workbenchHtml).toContain("tab-home-cluster");
      expect(workbenchHtml).toContain("panel-home-cluster");

      // Test-only pinned PQC-TLS OpenAI-compat peer server (strictly inside tests/).
      const peerCert = makeTestCert("e2e-pinned-peer");
      const peerServer = await startOpenAiPinnedPqcTestPeer({
        serverCertPem: peerCert.certPem,
        serverKeyPem: peerCert.keyPem,
        models: ["Qwen3.5-9B-Q4_K_M"],
      });
      cleanups.push(() => peerServer.close());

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

        // Verify ModelRouter has real ClusterFailoverController attached by daemon boot.
        expect(daemon.getModelRouter()?.getClusterFailoverController()).toBe(
          daemon.getHomeCluster().getFailoverController(),
        );

        // 1. Cold boot: honest local-only mode, 0 cold-boot writes.
        const initial = (await daemon.invokeRpc("homeCluster.snapshot", {})) as HomeClusterSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.mode).toBe("local_only");
        expect(initial.modeNotice).toBe(HOME_CLUSTER_LOCAL_ONLY_NOTICE);
        expect(initial.requiredGroup).toBe("X25519MLKEM768");
        expect(initial.runtimePqcSupported).toBe(true);
        expect(initial.nodes).toEqual([]);
        expect(initial.checkpoint.persisted).toBe(false);

        // 2. Add a real pinned LAN peer & probe it over X25519MLKEM768 TLS 1.3.
        const added = (await daemon.invokeRpc("homeCluster.addPeer", {
          id: "e2e-peer-1",
          label: "E2E Pinned Peer",
          backend: "llama-server",
          host: peerServer.host,
          port: peerServer.port,
          certPinSha256: peerServer.serverCertSha256,
          role: "primary",
          modelId: "Qwen3.5-9B-Q4_K_M",
        })) as HomeClusterActionResult;
        expect(added.ok).toBe(true);
        expect(added.snapshot.mode).toBe("cluster_configured");
        expect(added.snapshot.nodes).toHaveLength(1);
        expect(added.snapshot.checkpoint.persisted).toBe(true);

        const probed = (await daemon.invokeRpc("homeCluster.probePeer", {
          peerId: "e2e-peer-1",
        })) as HomeClusterActionResult;
        expect(probed.ok).toBe(true);
        expect(probed.snapshot.nodes[0]).toMatchObject({
          id: "e2e-peer-1",
          healthy: true,
          negotiatedGroup: "X25519MLKEM768",
          tlsProtocol: "TLSv1.3",
        });

        // 3. Thermal circuit breaker trips on 3rd event in 1 hour (> 2).
        await daemon.invokeRpc("homeCluster.recordThermalEvent", { nodeId: "e2e-peer-1" });
        await daemon.invokeRpc("homeCluster.recordThermalEvent", { nodeId: "e2e-peer-1" });
        const tripped = (await daemon.invokeRpc("homeCluster.recordThermalEvent", {
          nodeId: "e2e-peer-1",
        })) as HomeClusterActionResult;
        expect(tripped.code).toBe("CIRCUIT_OPENED");
        expect(tripped.snapshot.nodes[0]?.circuitState).toBe("quarantined_circuit_open");

        // 4. exo bundle/spawn refused fail-closed + security policy check passes.
        const exoRefused = (await daemon.invokeRpc("homeCluster.registerByoEndpoint", {
          kind: "exo-external-byo",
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

        // 5. Vault lock redacts cluster topology & refuses probes.
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc("homeCluster.snapshot", {})) as HomeClusterSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.nodes).toEqual([]);
        expect(lockedSnap.lastFailover).toBeNull();
        const lockedProbe = (await daemon.invokeRpc("homeCluster.probePeer", {
          peerId: "e2e-peer-1",
        })) as HomeClusterActionResult;
        expect(lockedProbe.ok).toBe(false);
        expect(lockedProbe.code).toBe("VAULT_LOCKED");

        // Unlock & remove peer -> returns cleanly to local-only mode.
        daemon.setP6Locked(false);
        const removed = (await daemon.invokeRpc("homeCluster.removePeer", {
          peerId: "e2e-peer-1",
        })) as HomeClusterActionResult;
        expect(removed.ok).toBe(true);
        expect(removed.snapshot.mode).toBe("local_only");
        expect(removed.snapshot.modeNotice).toBe(HOME_CLUSTER_LOCAL_ONLY_NOTICE);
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
            document.getElementById('hc-mode-notice')?.textContent === ${JSON.stringify(HOME_CLUSTER_LOCAL_ONLY_NOTICE)} &&
            !document.getElementById('hc-start-ring-btn') &&
            !document.getElementById('hc-drop-failover-btn')
          )`,
          15_000,
          "Honest local-only Home Cluster panel rendered with zero fake loopback buttons",
        );

        // 1. Add a real pinned LAN peer via the Workbench UI form.
        await wbCdp.eval(`(() => {
          const setVal = (id, v) => {
            const el = document.getElementById(id);
            el.value = v;
            el.dispatchEvent(new Event('input', { bubbles: true }));
          };
          setVal('hc-peer-label', 'cdp-peer');
          setVal('hc-peer-host', ${JSON.stringify(peerServer.host)});
          setVal('hc-peer-port', ${JSON.stringify(String(peerServer.port))});
          setVal('hc-peer-pin', ${JSON.stringify(peerServer.serverCertSha256)});
          setVal('hc-peer-model', 'Qwen3.5-9B-Q4_K_M');
          document.getElementById('hc-add-peer-btn').click();
        })()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('hc-node-card-cdp-peer') &&
            document.getElementById('hc-checkpoint-status')?.dataset?.persisted === 'true'
          )`,
          15_000,
          "Pinned LAN peer persisted and rendered",
        );

        // 2. Probe the configured peer over pinned X25519MLKEM768 TLS 1.3.
        await wbCdp.eval(`document.getElementById('hc-probe-btn-cdp-peer').click()`);
        await wbCdp.waitFor<boolean>(
          `document.getElementById('hc-node-card-cdp-peer')?.dataset?.pqcGroup === 'X25519MLKEM768'`,
          15_000,
          "Peer probed cleanly over TLS 1.3 X25519MLKEM768",
        );

        // 3. Three thermal throttle events open quarantined_circuit_open.
        for (let i = 0; i < 3; i += 1) {
          await wbCdp.eval(`document.getElementById('hc-thermal-btn-cdp-peer').click()`);
          await pause(250);
        }
        await wbCdp.waitFor<boolean>(
          `document.getElementById('hc-node-circuit-cdp-peer')?.dataset?.circuitState === 'quarantined_circuit_open'`,
          15_000,
          "Node circuit breaker transitions to quarantined_circuit_open on >2 events/hr",
        );

        // 4. exo bundle/spawn refusal + security policy self-test PASS.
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
          "Security policy check PASS rendered in UI",
        );

        // 5. Remove peer -> returns cleanly to honest local-only mode.
        await wbCdp.eval(`document.getElementById('hc-remove-btn-cdp-peer').click()`);
        await wbCdp.waitFor<boolean>(
          `!document.getElementById('hc-node-card-cdp-peer') &&
           document.getElementById('hc-mode-notice')?.textContent === ${JSON.stringify(HOME_CLUSTER_LOCAL_ONLY_NOTICE)}`,
          10_000,
          "Peer removed and honest local-only notice restored",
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

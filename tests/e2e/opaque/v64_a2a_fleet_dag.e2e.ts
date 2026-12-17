import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DaemonIpcClient } from "../../../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  A2aFleetActionResult,
  A2aFleetSnapshot,
  SignedAaifAgentCard,
} from "../../../src/shared/v64A2aFleetIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v6.4 Track 2 Dual-Mode Live Electron & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v64_a2a_fleet_dag.e2e.ts`).
 *
 * Exercises the Workbench *Personal Fleet DAG* tab end-to-end against a real standalone
 * pinned-mTLS Worker OS process (`scripts/v64-a2a-worker-node.ts`):
 *   1. Built artifact verification (`out/main/index.js`, `out/preload/workbench.cjs` with `0`
 *      preload chunks, `out/renderer/workbench.html` mounting `#tab-fleet` & `#panel-fleet`).
 *   2. Enrolling a verified signed Ed25519 AAIF Agent Card via live Workbench UI / IPC.
 *   3. Dispatching a real 2-step cross-process Mission DAG (`read_only` probe -> `write_or_destructive` write).
 *   4. Verifying `awaiting_owner_approval` halt in UI, clicking 1-click Owner Approve button,
 *      confirming completion + verified SHA-256 artifact digest + zero uncaught page exceptions!
 *
 * Supports BOTH:
 *   - Live built Electron 45 CDP execution on `127.0.0.1` (default when Electron binary exists)
 *   - Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
 */

const WORKER_SCRIPT = resolve(REPO_ROOT, "scripts/v64-a2a-worker-node.ts");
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

async function spawnStandaloneWorker(opts: {
  workDir: string;
  clientNodeId: string;
  clientCertSha256: string;
  clientPubKeyPem: string;
}): Promise<{ child: ChildProcess; card: SignedAaifAgentCard; certSha256: string }> {
  const child = spawn(
    process.execPath,
    [
      WORKER_SCRIPT,
      "--node-id",
      "e2e-fleet-worker",
      "--display-name",
      "E2E Fleet Worker",
      "--work-dir",
      opts.workDir,
      "--allowed-client-pin",
      opts.clientCertSha256,
      "--client-node-id",
      opts.clientNodeId,
    ],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        A2A_WORKER_CLIENT_PUBKEY_PEM: opts.clientPubKeyPem,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const stderrChunks: string[] = [];
  let lineBuf = "";
  const ready = await new Promise<{ card: SignedAaifAgentCard; certSha256: string }>((res, rej) => {
    const timer = setTimeout(
      () => rej(new Error(`E2E worker failed to start: ${stderrChunks.join("")}`)),
      15_000,
    );
    child.stderr?.on("data", (b: Buffer) => stderrChunks.push(b.toString("utf8")));
    child.stdout?.on("data", (b: Buffer) => {
      lineBuf += b.toString("utf8");
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (parsed["event"] === "ready") {
            clearTimeout(timer);
            res({
              card: parsed["card"] as SignedAaifAgentCard,
              certSha256: String(parsed["certSha256"]),
            });
          }
        } catch {
          // ignore
        }
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      rej(new Error(`E2E worker exited (${String(code)}): ${stderrChunks.join("")}`));
    });
  });
  return { child, ...ready };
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

describe("Phase v6.4 Track 2 Dual-Mode E2E: Workbench Personal Fleet DAG & Pinned-mTLS AAIF A2A", () => {
  it(
    "[Tier 2][v6.4] exercises Workbench Personal Fleet DAG tab end-to-end with signed Agent Card enrollment, 2-step DAG execution, Owner Approve gate, and verified SHA-256 artifact",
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

      const [preloadSrc, wbHtml] = await Promise.all([
        readFile(preloadWorkbench, "utf8"),
        readFile(rendererWorkbench, "utf8"),
      ]);
      expect(preloadSrc).toContain("a2a-fleet:status");
      expect(preloadSrc).toContain("a2a-fleet:enroll-node");
      expect(preloadSrc).toContain("a2a-fleet:dispatch-mission");
      expect(preloadSrc).toContain("a2a-fleet:approve-step");
      expect(preloadSrc).toContain("a2a-fleet:abort-mission");
      expect(wbHtml).toContain("tab-fleet");
      expect(wbHtml).toContain("panel-fleet");

      const tmpRoot = join(tmpdir(), `astra-v64-fleet-e2e-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const workerDir = join(tmpRoot, "worker-out");
      const daemonSocket = join(tmpRoot, "daemon.sock");

      await Promise.all([
        mkdir(fakeHome, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(xdgCache, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
        mkdir(workerDir, { recursive: true }),
      ]);

      // ── Mode B: Forced Offline Headless Daemon Fallback (ASTRA_E2E_FORCE_HEADLESS_DAEMON=1) ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v64-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const requireRpc = (name: string) => {
          const fn = daemon.getRegisteredRpcHandler(name);
          if (!fn) throw new Error(`Missing registered RPC handler: ${name}`);
          return fn;
        };
        const noEvents = { emitEvent: () => undefined };

        const localId = (await requireRpc("a2aFleet.localIdentity")({}, noEvents)) as {
          nodeId: string;
          certSha256: string;
          signingPublicKeyPem: string;
        };
        const worker = await spawnStandaloneWorker({
          workDir: workerDir,
          clientNodeId: localId.nodeId,
          clientCertSha256: localId.certSha256,
          clientPubKeyPem: localId.signingPublicKeyPem,
        });
        activeChildren.push(worker.child);

        const enrolled = (await requireRpc("a2aFleet.enrollNode")(
          { card: worker.card, expectedCertSha256: worker.certSha256 },
          noEvents,
        )) as A2aFleetActionResult;
        expect(enrolled.ok).toBe(true);

        const dispatched = (await requireRpc("a2aFleet.dispatchMission")(
          {
            missionId: "headless_dag_01",
            title: "Headless 2-Step Fleet DAG",
            nodes: [
              {
                id: "probe",
                title: "Remote Build Probe",
                targetNodeId: "e2e-fleet-worker",
                skill: "fleet.build_probe",
                accessClass: "read_only",
                taskScopedPayload: { target: "headless-ci" },
              },
              {
                id: "write",
                title: "Remote Artifact Write",
                targetNodeId: "e2e-fleet-worker",
                skill: "fleet.write_artifact",
                dependsOn: ["probe"],
                accessClass: "write_or_destructive",
                taskScopedPayload: { fileName: "headless.txt", content: "v64-headless-ok" },
              },
            ],
          },
          noEvents,
        )) as A2aFleetActionResult;
        expect(dispatched.ok).toBe(true);

        const paused = await daemon
          .getA2aFleet()
          .getOrchestrator()
          .waitForMissionSettledOrAwaitingApproval("headless_dag_01");
        expect(paused?.status).toBe("awaiting_owner_approval");
        expect(paused?.steps.find((s) => s.id === "probe")?.status).toBe("completed");
        expect(paused?.steps.find((s) => s.id === "write")?.status).toBe("awaiting_owner_approval");

        const approved = (await requireRpc("a2aFleet.approveStep")(
          {
            missionId: "headless_dag_01",
            stepId: "write",
            allow: true,
            ownerConfirmed: true,
            byEndpoint: "desktop",
          },
          noEvents,
        )) as A2aFleetActionResult;
        expect(approved.ok).toBe(true);

        const done = await daemon
          .getA2aFleet()
          .getOrchestrator()
          .waitForMissionSettledOrAwaitingApproval("headless_dag_01");
        expect(done?.status).toBe("completed");
        expect(done?.completedSteps).toBe(2);
        expect(done?.steps.find((s) => s.id === "write")?.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
        return;
      }

      // ── Mode A: Live Built Electron 45 CDP Execution on 127.0.0.1 ──
      const cdpPort = await pickEphemeralLoopbackPort();
      const child = spawn(
        electronBin,
        [
          `--remote-debugging-port=${cdpPort}`,
          "--no-sandbox",
          "--disable-gpu-sandbox",
          mainEntry,
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            HOME: fakeHome,
            USERPROFILE: fakeHome,
            XDG_CONFIG_HOME: xdgConfig,
            XDG_DATA_HOME: xdgData,
            XDG_CACHE_HOME: xdgCache,
            ASTRA_NAVI_DATA_DIR: dataDir,
            ASTRA_NAVI_WORKSPACE: workspaceDir,
            ASTRA_NAVI_DAEMON_SOCKET: daemonSocket,
            ASTRA_NAVI_PASSPHRASE: "v64-e2e-live-electron-passphrase",
            ASTRA_NAVI_DOGFOOD_WORKBENCH: "1",
            ASTRA_NAVI_DISABLE_GPU_COMPOSITING: "1",
            ELECTRON_ENABLE_LOGGING: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeChildren.push(child);

      const stderrLines: string[] = [];
      child.stderr?.on("data", (buf: Buffer) => stderrLines.push(buf.toString("utf8")));

      const workbenchTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("workbench.html"),
        30_000,
      );
      const wbWs = workbenchTarget.webSocketDebuggerUrl;
      if (!wbWs) throw new Error("Missing Workbench CDP websocket URL");
      const wbCdp = await LoopbackCdpClient.connect(wbWs);

      try {
        const wbReady = await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.a2aFleet &&
            document.getElementById('tab-fleet') &&
            document.getElementById('panel-fleet') &&
            document.getElementById('a2a-fleet-dag-root')
          )`,
          20_000,
          "Workbench Personal Fleet DAG tab & initial snapshot hydrated",
        );
        expect(wbReady).toBe(true);

        // Switch to Personal Fleet DAG tab
        await wbCdp.eval(`document.getElementById('tab-fleet').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById('a2a-fleet-dag-root') && !document.getElementById('panel-fleet').hidden)`,
          15_000,
          "Personal Fleet DAG panel visible",
        );

        // Fetch live daemon orchestrator identity via Unix socket RPC so we can pair a real Worker OS process!
        const liveDaemonClient = new DaemonIpcClient({
          socketPath: daemonSocket,
          dataDir,
          timeoutMs: 25_000,
        });
        await liveDaemonClient.connect();
        let worker: { child: ChildProcess; card: SignedAaifAgentCard; certSha256: string };
        try {
          const localId = await liveDaemonClient.call<{
            nodeId: string;
            certSha256: string;
            signingPublicKeyPem: string;
          }>("a2aFleet.localIdentity", {});
          worker = await spawnStandaloneWorker({
            workDir: workerDir,
            clientNodeId: localId.nodeId,
            clientCertSha256: localId.certSha256,
            clientPubKeyPem: localId.signingPublicKeyPem,
          });
          activeChildren.push(worker.child);
        } finally {
          liveDaemonClient.close();
        }

        // Enroll signed Ed25519 Agent Card directly through the Workbench UI form!
        await wbCdp.eval(`(() => {
          const ta = document.getElementById('a2a-fleet-card-json');
          ta.value = ${JSON.stringify(JSON.stringify(worker.card))};
          document.getElementById('a2a-fleet-enroll-btn').click();
        })()`);

        await wbCdp.waitFor<boolean>(
          `(document.getElementById('a2a-fleet-nodes-list')?.textContent || '').includes('E2E Fleet Worker') &&
           (document.getElementById('a2a-fleet-nodes-list')?.textContent || '').includes('Signed Card Verified')`,
          15_000,
          "Enrolled signed AAIF Agent Card rendered in Workbench Personal Fleet DAG tab",
        );

        // Dispatch a real 2-step cross-process Mission DAG via live Workbench preload bridge!
        const dispatchRes = await wbCdp.eval<A2aFleetActionResult>(
          `window.workbench.a2aFleet.dispatchMission({
            missionId: "wb_live_dag_01",
            title: "Live Workbench Fleet Build & Artifact Write",
            nodes: [
              {
                id: "probe",
                title: "Build Probe",
                targetNodeId: "e2e-fleet-worker",
                skill: "fleet.build_probe",
                accessClass: "read_only",
                taskScopedPayload: { target: "electron-cdp-live" }
              },
              {
                id: "write",
                title: "Write Verified Artifact",
                targetNodeId: "e2e-fleet-worker",
                skill: "fleet.write_artifact",
                dependsOn: ["probe"],
                accessClass: "write_or_destructive",
                taskScopedPayload: { fileName: "wb-live.txt", content: "electron-cdp-verified" }
              }
            ]
          })`,
        );
        expect(dispatchRes.ok).toBe(true);

        // Poll refresh until step-1 completes & step-2 halts visibly on Owner Approval button!
        await wbCdp.waitFor<boolean>(
          `(() => {
            return window.workbench.a2aFleet.getStatus().then((snap) => {
              const m = snap.missions.find((x) => x.missionId === 'wb_live_dag_01');
              return Boolean(m && m.status === 'awaiting_owner_approval');
            });
          })()`,
          15_000,
          "Mission DAG paused in awaiting_owner_approval",
        );

        await wbCdp.eval(`document.getElementById('wb-refresh').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.querySelector('[data-a2a-approve-step="write"]'))`,
          10_000,
          "1-click Owner Approve Write Edge button rendered in Workbench UI",
        );

        // Click 1-click Owner Approve button in the live Electron UI!
        await wbCdp.eval(`document.querySelector('[data-a2a-approve-step="write"]').click()`);

        await wbCdp.waitFor<boolean>(
          `(() => {
            return window.workbench.a2aFleet.getStatus().then((snap) => {
              const m = snap.missions.find((x) => x.missionId === 'wb_live_dag_01');
              return Boolean(m && m.status === 'completed' && m.completedSteps === 2);
            });
          })()`,
          15_000,
          "Mission DAG completed after 1-click Owner approval",
        );

        await wbCdp.eval(`document.getElementById('wb-refresh').click()`);
        await wbCdp.waitFor<boolean>(
          `(document.getElementById('a2a-fleet-dag-list')?.textContent || '').includes('COMPLETED') &&
           (document.getElementById('a2a-fleet-dag-list')?.textContent || '').includes('SHA-256:')`,
          10_000,
          "Verified SHA-256 artifact digest & COMPLETED state rendered in Workbench UI",
        );

        const finalSnap = await wbCdp.eval<A2aFleetSnapshot>(`window.workbench.a2aFleet.getStatus()`);
        const m = finalSnap.missions.find((x) => x.missionId === "wb_live_dag_01");
        expect(m?.steps.find((s) => s.id === "write")?.artifactSha256).toMatch(/^[0-9a-f]{64}$/);
        expect(wbCdp.pageExceptions, `Workbench page exceptions: ${stderrLines.join("")}`).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(120_000),
  );
});

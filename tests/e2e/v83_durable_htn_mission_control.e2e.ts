import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../src/core/config.ts";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import type {
  DurableHtnActionResult,
  DurableHtnSnapshotView,
} from "../../src/shared/v83DurableHtnIpc.ts";
import { testLimit } from "../helpers/testLimit.ts";
import { REPO_ROOT } from "./helpers/contractProbe.ts";

/**
 * Roadmap v8 Phase `v8.3` Track 1 Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof
 * (`tests/e2e/v83_durable_htn_mission_control.e2e.ts`).
 *
 * Exercises the mounted Mission Control *Durable HTN Missions & WebDreamer Lookahead* surface:
 * - `#tab-missions`, `#panel-missions`, `#durable-htn-root`
 * - `#dhtn-create-mission-btn`, `#dhtn-lookahead-btn`, `#dhtn-selftest-btn`
 * - `#dhtn-ledger-summary`, `#dhtn-brier-badge`, `#dhtn-lookahead-card`, `#dhtn-missions-list`
 * - Irreversibility suspend gate (`AWAITING_USER_APPROVAL`) Approve button & completion!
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
      } else if (
        msg.method === "Runtime.consoleAPICalled" &&
        msg.params?.["type"] === "error"
      ) {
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

describe("Phase v8.3 Track 1 Dual-Mode E2E: Mission Control Durable HTN Missions & WebDreamer Lookahead", () => {
  it(
    "[Tier 2][v8.3] exercises Mission Control Durable HTN Missions, Ed25519 envelope, AWAITING_USER_APPROVAL gate, WebDreamer lookahead, and Brier auto-disable end-to-end",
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
      expect(workbenchPreloadSrc).toContain("durable-htn:snapshot");
      expect(workbenchPreloadSrc).toContain("durable-htn:create-mission");
      expect(workbenchPreloadSrc).toContain("durable-htn:step-mission");
      expect(workbenchPreloadSrc).toContain("durable-htn:resolve-approval");
      expect(workbenchPreloadSrc).toContain("durable-htn:run-lookahead-preview");
      expect(workbenchPreloadSrc).toContain("durable-htn:run-chaos-self-test");
      expect(workbenchHtml).toContain("panel-missions");

      const tmpRoot = join(tmpdir(), `astra-v83-e2e-${Date.now()}-${Math.random().toString(16).slice(2)}`);
      activeTmpRoot = tmpRoot;
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const cacheDir = join(tmpRoot, "cache");
      const userDataDir = join(tmpRoot, "user-data");
      await Promise.all([
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
        mkdir(cacheDir, { recursive: true }),
        mkdir(userDataDir, { recursive: true }),
      ]);

      const forceHeadless = process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1";
      const hasDisplay = Boolean(process.env["DISPLAY"] || process.env["WAYLAND_DISPLAY"]);
      const canLaunchElectron =
        !forceHeadless &&
        existsSync(electronBin) &&
        (process.platform === "win32" || process.platform === "darwin" || hasDisplay);

      if (!canLaunchElectron) {
        const cfg = new ConfigStore(join(dataDir, "config.json"));
        await cfg.update({});
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          cacheDirOverride: cacheDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v83-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        // 0 cold-boot writes check
        const initial = (await daemon.invokeRpc("durableHtn.snapshot", {})) as DurableHtnSnapshotView;
        expect(initial.vaultLocked).toBe(false);
        expect(initial.storage.sealedFile).toBe("durable-htn-missions.enc");
        expect(initial.storage.persisted).toBe(false);

        const selfTest = (await daemon.invokeRpc(
          "durableHtn.runChaosSelfTest",
          {},
        )) as DurableHtnActionResult;
        expect(selfTest.ok).toBe(true);
        expect(selfTest.missionId).toBeTruthy();
        expect(selfTest.snapshot.storage.persisted).toBe(true);
        const mission = selfTest.snapshot.missions.find((m) => m.missionId === selfTest.missionId);
        expect(mission?.state).toBe("AWAITING_USER_APPROVAL");
        expect(mission?.envelope.signatureVerified).toBe(true);
        expect(selfTest.snapshot.lastLookaheadPreview?.pruningApplied).toBe(true);
        expect(selfTest.snapshot.lastLookaheadPreview?.elapsedMs).toBeLessThan(800);

        // Approve irreversibility suspend gate and finish mission
        const approved = (await daemon.invokeRpc("durableHtn.resolveApproval", {
          missionId: selfTest.missionId,
          nodeId: mission?.pendingApprovalNodeId,
          decision: "approve",
        })) as DurableHtnActionResult;
        expect(approved.ok).toBe(true);
        const finished = (await daemon.invokeRpc("durableHtn.stepMission", {
          missionId: selfTest.missionId,
        })) as DurableHtnActionResult;
        expect(finished.ok).toBe(true);
        expect(
          finished.snapshot.missions.find((m) => m.missionId === selfTest.missionId)?.state,
        ).toBe("COMPLETED");

        // Trigger Brier calibration drift auto-disable
        for (let i = 0; i < 6; i += 1) {
          await daemon.invokeRpc("durableHtn.recordLookaheadOutcome", {
            predictedHazardProbability: 0.92,
            actualAdverseOutcome: false,
          });
        }
        const driftedSnap = (await daemon.invokeRpc(
          "durableHtn.snapshot",
          {},
        )) as DurableHtnSnapshotView;
        expect(driftedSnap.lookaheadCalibration.pruningAutoDisabled).toBe(true);
        expect(driftedSnap.lookaheadCalibration.disableReason).toBe("BRIER_CALIBRATION_DRIFT");

        // Vault lock redaction + mutation refusal
        daemon.setP6Locked(true);
        const lockedSnap = (await daemon.invokeRpc(
          "durableHtn.snapshot",
          {},
        )) as DurableHtnSnapshotView;
        expect(lockedSnap.vaultLocked).toBe(true);
        expect(lockedSnap.missions).toEqual([]);
        const lockedMutate = (await daemon.invokeRpc(
          "durableHtn.runChaosSelfTest",
          {},
        )) as DurableHtnActionResult;
        expect(lockedMutate.ok).toBe(false);
        expect(lockedMutate.code).toBe("VAULT_LOCKED");
        return;
      }

      // Mode A: Live built Electron 45 CDP execution on 127.0.0.1
      const cdpPort = await pickEphemeralLoopbackPort();
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const daemonSocket = join(tmpRoot, "daemon.sock");
      await Promise.all([
        mkdir(fakeHome, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(xdgCache, { recursive: true }),
      ]);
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
        ASTRA_NAVI_PASSPHRASE: "v83-e2e-cdp-passphrase",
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

      let wbClient: LoopbackCdpClient | null = null;
      try {
        const wbTarget = await waitForCdpTarget(
          cdpPort,
          (t) => t.type === "page" && t.url.includes("workbench.html"),
          30_000,
        );
        const wbWsUrl = wbTarget.webSocketDebuggerUrl;
        if (!wbWsUrl) throw new Error("Missing CDP websocket URL on workbench target");
        wbClient = await LoopbackCdpClient.connect(wbWsUrl);
        await wbClient.waitFor(
          `Boolean(window.workbench && window.workbench.durableHtn && document.getElementById("durable-htn-root") && document.getElementById("dhtn-selftest-btn"))`,
          25_000,
          "Mission Control Durable HTN panel mounted",
        );

        // Click Run Durable Self-Test live in Electron 45
        await wbClient.eval(`document.getElementById("dhtn-selftest-btn").click()`);
        await wbClient.waitFor(
          `Boolean(document.getElementById("dhtn-selftest-summary") && document.getElementById("dhtn-lookahead-card") && document.getElementById("dhtn-missions-list")?.textContent?.includes("AWAITING_USER_APPROVAL"))`,
          20_000,
          "Self-test mission parked in AWAITING_USER_APPROVAL with lookahead card",
        );

        // Allow the waiting step as he would: open the task, read to the end of its question, press.
        // The button takes a yes only a moment after the end was on the screen, so press until it does.
        await wbClient.waitFor(
          `(() => {
            if (document.getElementById("dhtn-missions-list")?.textContent?.includes("READY")) return true;
            const line = document.querySelector('.task[data-key^="goal:"]');
            if (line && line.getAttribute("aria-current") !== "true") line.click();
            const btn = document.querySelector('[id^="dhtn-approve-gate-"]');
            btn?.closest(".ask")?.querySelector(".exact-end")?.scrollIntoView({ block: "end" });
            if (btn && btn.getAttribute("aria-disabled") !== "true") btn.click();
            return false;
          })()`,
          15_000,
          "Mission resumed to READY after gate approval",
        );

        // Step final leaf node to COMPLETED
        await wbClient.eval(`(() => {
          const btn = document.querySelector('[id^="dhtn-step-"]');
          if (!btn) throw new Error("Missing step button");
          btn.click();
          return true;
        })()`);
        await wbClient.waitFor(
          `Boolean(document.getElementById("dhtn-missions-list")?.textContent?.includes("COMPLETED"))`,
          15_000,
          "Mission COMPLETED live in Electron 45",
        );

        // Assert zero console/page errors!
        expect(wbClient.pageExceptions).toEqual([]);
        expect(wbClient.consoleErrors).toEqual([]);
      } finally {
        wbClient?.close();
      }
    },
    testLimit(60_000),
  );
});

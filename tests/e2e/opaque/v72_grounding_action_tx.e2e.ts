import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { POST_ACT_VERIFY_BUDGET_MS, PRE_ACT_GUARD_BUDGET_MS } from "../../../src/core/actionTransaction.ts";
import { ConfigStore } from "../../../src/core/config.ts";
import { computeDirectoryTreeManifest } from "../../../src/core/dryRun.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  ComputerUseMutationResult,
  ComputerUseSnapshotView,
} from "../../../src/shared/v72ComputerUseIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { openSettingsPages } from "../helpers/settingsPages.ts";

/**
 * Phase v7.2 Track 1 Dual-Mode Live Electron & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v72_grounding_action_tx.e2e.ts`).
 *
 * Exercises BOTH mounted Phase v7.2 Track 1 surfaces end-to-end:
 *   1. Workbench *Computer Use & Grounding* inspector tab (`#tab-computer-use`,
 *      `#panel-computer-use`, `#computer-use-grounding-tier`, `#computer-use-native-hands-card`,
 *      `#computer-use-probe-hands-btn`, `#computer-use-action-tx-card`,
 *      `#computer-use-run-selftest-btn`, `#computer-use-tx-receipts`) — verifying SPDX-pinned
 *      grounding tier switching + persistence, native Linux Rust AT-SPI2/Wayland EIS status, and
 *      live `< 20 ms` Pre-Act focus-steal block + fail-closed UAC modal taint + byte-identical CoW
 *      rollback self-test.
 *   2. Settings Senses *Visual grounding tier (4K native-DPI)* selector (`#groundingTier`) synced
 *      through the live Settings IPC persistence pipeline.
 *
 * Supports BOTH:
 *   - Live built Electron 45 CDP execution on `127.0.0.1` (default when Electron binary exists)
 *   - Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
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

describe("Phase v7.2 Track 1 Dual-Mode E2E: Workbench Computer Use & Grounding + Settings Tier", () => {
  it(
    "[Tier 2][v7.2] exercises Workbench Computer Use & Grounding inspector, ActionTransaction CoW rollback, and Settings grounding tier end-to-end",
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
      expect(workbenchPreloadSrc).toContain("computer-use:snapshot");
      expect(workbenchPreloadSrc).toContain("computer-use:set-grounding-tier");
      expect(workbenchPreloadSrc).toContain("computer-use:probe-native-hands");
      expect(workbenchPreloadSrc).toContain("computer-use:run-self-test");
      expect(workbenchHtml).toContain("tab-computer-use");
      expect(workbenchHtml).toContain("panel-computer-use");

      const tmpRoot = join(tmpdir(), `astra-v72-cu-e2e-${Date.now()}-${process.pid}`);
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

      // ── Mode B: Forced Offline Headless Daemon Fallback (ASTRA_E2E_FORCE_HEADLESS_DAEMON=1) ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const config = new ConfigStore(join(dataDir, "config.json"));
        await config.load();
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          config,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v72-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const runner = daemon.getActionTransactionRunner();
        const grounder = daemon.getVisualGrounder();
        const reach = daemon.getReach();
        expect(runner).toBeTruthy();
        expect(grounder).toBeTruthy();
        expect(reach?.actionTransactionRunner).toBe(runner);
        if (!runner) throw new Error("Expected daemon ActionTransactionRunner");

        // Verify grounding tier config persistence
        expect(config.value.sight.groundingTier).toBe("brain-mmproj-2pass");
        await config.update({
          sight: { ...config.value.sight, groundingTier: "gta1-7b" },
        });
        expect(config.value.sight.groundingTier).toBe("gta1-7b");

        // Verify live closed-loop ActionTransaction focus-steal guard + modal fail-closed + byte-identical CoW rollback
        const sandbox = join(tmpRoot, "cow-sandbox");
        await mkdir(sandbox, { recursive: true });
        await writeFile(join(sandbox, "state.json"), '{"version":72}\n', "utf8");
        const beforeManifest = await computeDirectoryTreeManifest(sandbox);

        const targetWindow = {
          id: "headless-win",
          pid: 5150,
          app: "code",
          title: "Headless Chaos Test",
          x: 0,
          y: 0,
          width: 1280,
          height: 720,
        };
        const steal = await runner.execute({
          actionName: "headless:focus_steal",
          tier: "visual_grounding",
          targetWindow,
          expectedConditions: [{ kind: "focusWindow", expectedPid: 5150 }],
          getLiveActiveWindow: async () => ({ ...targetWindow, pid: 9999, app: "thief" }),
          executeAction: async () => {
            throw new Error("Must not execute HID on stolen focus");
          },
          observePostAction: async () => ({ liveWindow: { ...targetWindow, pid: 9999, app: "thief" } }),
        });
        expect(steal.ok).toBe(false);
        expect(steal.hidInjectionsExecuted).toBe(0);
        expect(steal.preActLatencyMs).toBeLessThan(PRE_ACT_GUARD_BUDGET_MS);

        const rollbackTx = await runner.execute({
          actionName: "headless:modal_cow_rollback",
          tier: "visual_grounding",
          targetWindow,
          mutatingWorkspaceDir: sandbox,
          expectedConditions: [{ kind: "focusWindow", expectedPid: 5150 }],
          getLiveActiveWindow: async () => targetWindow,
          executeAction: async () => {
            await writeFile(join(sandbox, "state.json"), '{"corrupted":true}\n', "utf8");
          },
          observePostAction: async () => ({
            liveWindow: {
              ...targetWindow,
              app: "polkit-agent",
              title: "Authentication Required — Confirm Payment",
              dialog: true,
            },
          }),
        });
        expect(rollbackTx.ok).toBe(false);
        expect(rollbackTx.classification).toBe("unexpected_modal");
        expect(rollbackTx.visualTaintLatched).toBe(true);
        expect(rollbackTx.cowRollback?.verifiedByteIdentical).toBe(true);
        expect(rollbackTx.postActLatencyMs).toBeLessThan(POST_ACT_VERIFY_BUDGET_MS);
        const afterManifest = await computeDirectoryTreeManifest(sandbox);
        expect(afterManifest.treeSha256).toBe(beforeManifest.treeSha256);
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
        ASTRA_NAVI_PASSPHRASE: "v72-e2e-live-electron-passphrase",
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

      const stageTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("index.html"),
        30_000,
      );
      if (!stageTarget.webSocketDebuggerUrl) {
        throw new Error("Missing stage CDP websocket URL");
      }
      const stageCdp = await LoopbackCdpClient.connect(stageTarget.webSocketDebuggerUrl);
      let wbCdp: LoopbackCdpClient | null = null;
      let settingsCdp: LoopbackCdpClient | null = null;

      try {
        // ── Part 1: Workbench *Computer Use & Grounding* Tab via Live CDP ──
        const wbTarget = await waitForCdpTarget(
          cdpPort,
          (t) => t.type === "page" && t.url.includes("workbench.html"),
          25_000,
        );
        if (!wbTarget.webSocketDebuggerUrl) {
          throw new Error("Missing workbench CDP websocket URL");
        }
        wbCdp = await LoopbackCdpClient.connect(wbTarget.webSocketDebuggerUrl);

        // Wait for Workbench ESM module hydration before clicking tab
        await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.computerUse &&
            document.getElementById('tab-computer-use') &&
            document.getElementById('panel-computer-use') &&
            document.getElementById('wb-subtitle') &&
            !document.getElementById('wb-subtitle').textContent.includes('Loading')
          )`,
          25_000,
          "Workbench hydration with Computer Use & Grounding bridge",
        );

        await wbCdp.eval(`document.getElementById('tab-computer-use').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('panel-computer-use') &&
            !document.getElementById('panel-computer-use').hidden &&
            document.getElementById('computer-use-grounding-tier') &&
            document.getElementById('computer-use-native-hands-card') &&
            document.getElementById('computer-use-run-selftest-btn')
          )`,
          15_000,
          "Computer Use & Grounding panel rendered",
        );

        const initialSnap = await wbCdp.eval<ComputerUseSnapshotView>(
          `window.workbench.computerUse.getSnapshot()`,
        );
        expect(initialSnap.activeGroundingTier).toBe("brain-mmproj-2pass");
        expect(initialSnap.groundingTiers.map((t) => t.id)).toEqual([
          "brain-mmproj-2pass",
          "gta1-7b",
          "ui-tars-1.5-7b",
        ]);
        expect(initialSnap.spdxHardBans).toContain("AGPL-3.0");
        expect(initialSnap.spdxHardBans).toContain("YOLOv8");
        expect(initialSnap.spdxHardBans).toContain("GUI-Actor");
        if (process.platform === "linux") {
          expect(initialSnap.nativeHands.nativeBinaryAvailable).toBe(true);
          expect(initialSnap.nativeHands.atspiDbusSupported).toBe(true);
          expect(initialSnap.nativeHands.waylandEisSupported).toBe(true);
        }

        // Switch grounding tier to SPDX-verified GTA1-7B via live IPC & verify DOM updates
        const tierRes = await wbCdp.eval<ComputerUseMutationResult>(
          `window.workbench.computerUse.setGroundingTier('gta1-7b')`,
        );
        expect(tierRes.ok).toBe(true);
        expect(tierRes.snapshot.activeGroundingTier).toBe("gta1-7b");

        // Trigger live Closed-Loop ActionTransaction & CoW Self-Test from UI button!
        await wbCdp.eval(`document.getElementById('computer-use-run-selftest-btn').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.querySelector('[data-tx-classification="unexpected_modal"]') &&
            document.getElementById('computer-use-tx-cow')?.textContent?.includes('1 / 1 byte-identical')
          )`,
          15_000,
          "Closed-loop ActionTransaction & CoW rollback receipt rendered",
        );

        const afterSelfTest = await wbCdp.eval<ComputerUseSnapshotView>(
          `window.workbench.computerUse.getSnapshot()`,
        );
        expect(afterSelfTest.actionTransaction.totalTransactions).toBeGreaterThanOrEqual(2);
        expect(afterSelfTest.actionTransaction.unexpectedModalPauses).toBeGreaterThanOrEqual(1);
        expect(afterSelfTest.actionTransaction.cowRollbacksVerifiedByteIdentical).toBeGreaterThanOrEqual(1);
        expect(afterSelfTest.actionTransaction.p95PreActLatencyMs).toBeLessThan(PRE_ACT_GUARD_BUDGET_MS);
        expect(afterSelfTest.actionTransaction.p95PostActLatencyMs).toBeLessThan(POST_ACT_VERIFY_BUDGET_MS);

        // ── Part 2: Settings Senses Grounding Tier sync verification via Live CDP ──
        await stageCdp.waitFor<boolean>("Boolean(window.aichan && window.aichan.openSettings)");
        let settingsTarget: CdpTarget;
        try {
          settingsTarget = await waitForCdpTarget(
            cdpPort,
            (t) => t.type === "page" && t.url.includes("settings.html"),
            5_000,
          );
        } catch {
          await stageCdp.eval("window.aichan.openSettings()");
          settingsTarget = await waitForCdpTarget(
            cdpPort,
            (t) => t.type === "page" && t.url.includes("settings.html"),
            15_000,
          );
        }
        if (!settingsTarget.webSocketDebuggerUrl) {
          throw new Error("Missing settings CDP websocket URL");
        }
        settingsCdp = await LoopbackCdpClient.connect(settingsTarget.webSocketDebuggerUrl);
        await openSettingsPages(settingsCdp, "hearing");
        await settingsCdp.waitFor<boolean>(
          `Boolean(document.getElementById('groundingTier') && document.getElementById('groundingTier').value === 'gta1-7b')`,
          15_000,
          "Settings #groundingTier reflects persisted gta1-7b selection",
        );

        // Switch back to default brain-mmproj-2pass in Settings and confirm Workbench sees it
        await settingsCdp.eval(`(() => {
          const sel = document.getElementById('groundingTier');
          sel.value = 'brain-mmproj-2pass';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await wbCdp.waitFor<boolean>(
          `window.workbench.computerUse.getSnapshot().then((s) => s.activeGroundingTier === 'brain-mmproj-2pass')`,
          10_000,
          "Workbench snapshot sees Settings groundingTier change",
        );

        expect(wbCdp.pageExceptions, `Workbench page exceptions: ${stderrLines.join("")}`).toEqual([]);
        expect(settingsCdp.pageExceptions).toEqual([]);
      } finally {
        settingsCdp?.close();
        wbCdp?.close();
        stageCdp.close();
      }
    },
    testLimit(90_000),
  );
});

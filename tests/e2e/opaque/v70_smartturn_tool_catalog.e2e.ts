import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildV70TwoHundredToolSuite } from "../../../scripts/eval-v70-deferred-200-tools.ts";
import { MAX_TIER0_PREFIX_TOKENS } from "../../../src/core/deferredToolCatalog.ts";
import { SMART_TURN_V3_PIN } from "../../../src/core/hubModelPins.ts";
import { SmartTurnV3EndpointDetector } from "../../../src/core/voice/listener.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type { SmartTurnStatusView } from "../../../src/shared/nativeVoiceIpc.ts";
import type {
  ToolCatalogSearchResponse,
  ToolCatalogSnapshotView,
} from "../../../src/shared/v70ToolCatalogIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v7.0 Track 2 Dual-Mode Live Electron & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v70_smartturn_tool_catalog.e2e.ts`).
 *
 * Exercises BOTH new Phase v7.0 Track 2 surfaces end-to-end:
 *   1. Settings *Voice & Latency* Smart Turn v3 endpointing panel (`#slot-smart-turn`,
 *      `#smart-turn-root`, `#smart-turn-session-badge`, `#smart-turn-p95-ms`,
 *      `#smart-turn-threshold-slider`, `#smart-turn-hold-nod-toggle`) with live IPC persistence.
 *   2. Workbench *Tool Catalog & Search* inspector tab (`#tab-tool-catalog`, `#panel-tool-catalog`,
 *      `#tool-catalog-prefix-budget`, `#tool-catalog-messages0-badge`, `#tool-catalog-search-input`,
 *      `#tool-catalog-search-btn`, `#tool-catalog-search-results`) with live BM25 + TDWA search
 *      preview and MCP10/taint policy badges.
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

describe("Phase v7.0 Track 2 Dual-Mode E2E: Settings SmartTurn v3 & Workbench Tool Catalog & Search", () => {
  it(
    "[Tier 2][v7.0] exercises Settings Voice & Latency SmartTurn v3 controls AND Workbench Tool Catalog & Search end-to-end",
    async () => {
      const electronBin = resolve(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const mainEntry = resolve(REPO_ROOT, "out/main/index.js");
      const preloadSettings = resolve(REPO_ROOT, "out/preload/settings.cjs");
      const preloadWorkbench = resolve(REPO_ROOT, "out/preload/workbench.cjs");
      const rendererSettings = resolve(REPO_ROOT, "out/renderer/settings.html");
      const rendererWorkbench = resolve(REPO_ROOT, "out/renderer/workbench.html");

      expect(existsSync(mainEntry), "Built out/main/index.js must exist").toBe(true);
      expect(existsSync(preloadSettings), "Built out/preload/settings.cjs must exist").toBe(true);
      expect(existsSync(preloadWorkbench), "Built out/preload/workbench.cjs must exist").toBe(true);
      expect(existsSync(rendererSettings), "Built out/renderer/settings.html must exist").toBe(true);
      expect(existsSync(rendererWorkbench), "Built out/renderer/workbench.html must exist").toBe(true);
      expect(existsSync(resolve(REPO_ROOT, "out/preload/chunks"))).toBe(false);

      const [settingsPreloadSrc, workbenchPreloadSrc, settingsHtml, workbenchHtml] =
        await Promise.all([
          readFile(preloadSettings, "utf8"),
          readFile(preloadWorkbench, "utf8"),
          readFile(rendererSettings, "utf8"),
          readFile(rendererWorkbench, "utf8"),
        ]);
      expect(settingsPreloadSrc).toContain("voice:smart-turn-status");
      expect(settingsPreloadSrc).toContain("voice:smart-turn-configure");
      expect(workbenchPreloadSrc).toContain("tool-catalog:snapshot");
      expect(workbenchPreloadSrc).toContain("tool-catalog:search");
      expect(workbenchPreloadSrc).toContain("tool-catalog:sync");
      expect(settingsHtml).toContain("slot-smart-turn");
      expect(workbenchHtml).toContain("tab-tool-catalog");
      expect(workbenchHtml).toContain("panel-tool-catalog");

      const tmpRoot = join(tmpdir(), `astra-v70-st-tc-e2e-${Date.now()}-${process.pid}`);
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
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v70-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        // 1. Verify SmartTurn v3 endpoint detector configuration & telemetry contract
        const detector = new SmartTurnV3EndpointDetector({
          completeThreshold: 0.72,
          holdNodEnabled: true,
        });
        const evalRes = await detector.evaluate({
          audio16k: new Float32Array(16_000),
          silenceMs: 250,
          speechMs: 800,
          partialText: "So I was thinking um",
        });
        expect(evalRes.decision).toBe("hold-hesitation");
        const telemetry = detector.getTelemetry();
        expect(telemetry.spdxLicense).toBe("BSD-2-Clause");
        expect(telemetry.revision).toBe(SMART_TURN_V3_PIN.hfRevision);
        expect(telemetry.completeThreshold).toBe(0.72);
        detector.setHoldNodEnabled(false);
        expect(detector.getTelemetry().holdNodEnabled).toBe(false);

        // 2. Verify live daemon Brain DeferredToolCatalog with 200 registered tools (< 2,200 prefix tokens)
        const brain = daemon.getBrain();
        expect(brain).toBeTruthy();
        if (!brain) throw new Error("Expected daemon Brain instance");
        const catalog = brain.getDeferredToolCatalog();
        const { descriptors, coreFunctions } = buildV70TwoHundredToolSuite();
        catalog.registerMany(descriptors);
        const snap = catalog.getSnapshot(coreFunctions);
        expect(snap.totalIndexedCount).toBeGreaterThanOrEqual(200);
        expect(snap.tier0PrefixTokensEstimate).toBeLessThan(MAX_TIER0_PREFIX_TOKENS);
        expect(snap.withinPrefixBudget).toBe(true);
        expect(snap.messages0Mutations).toBe(0);

        const hits = catalog.search("list kubernetes pods in production namespace", {
          category: "mcp",
          topK: 5,
        });
        expect(hits[0]?.name).toBe("mcp:kubernetes.list_pods");
        expect(hits[0]?.policyBadge.mcp10DualGate).toBe(true);
        expect(hits[0]?.policyBadge.taintsOnOutput).toBe(true);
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
        ASTRA_NAVI_PASSPHRASE: "v70-e2e-live-electron-passphrase",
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

      // ── Part 1: Settings *Voice & Latency* SmartTurn v3 Panel via Live CDP ──
      const stageTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("index.html"),
        30_000,
      );
      const stageWs = stageTarget.webSocketDebuggerUrl;
      if (!stageWs) throw new Error("Missing Stage CDP websocket URL");
      const stageCdp = await LoopbackCdpClient.connect(stageWs);

      let settingsCdp: LoopbackCdpClient | null = null;
      let wbCdp: LoopbackCdpClient | null = null;

      try {
        await stageCdp.waitFor<boolean>("Boolean(window.aichan && window.aichan.openSettings)");
        let settingsTarget: CdpTarget;
        try {
          settingsTarget = await waitForCdpTarget(
            cdpPort,
            (t) => t.type === "page" && t.url.includes("settings.html"),
            8_000,
          );
        } catch {
          await stageCdp.eval("window.aichan.openSettings()");
          settingsTarget = await waitForCdpTarget(
            cdpPort,
            (t) => t.type === "page" && t.url.includes("settings.html"),
            15_000,
          );
        }
        const settingsWs = settingsTarget.webSocketDebuggerUrl;
        if (!settingsWs) throw new Error("Missing Settings CDP websocket URL");
        settingsCdp = await LoopbackCdpClient.connect(settingsWs);

        await settingsCdp.waitFor<boolean>(
          `Boolean(
            window.aichanSettings &&
            window.aichanSettings.smartTurn &&
            document.getElementById('smart-turn-root') &&
            document.getElementById('smart-turn-threshold-slider') &&
            document.getElementById('smart-turn-hold-nod-toggle')
          )`,
          20_000,
          "Settings Smart Turn v3 panel mounted",
        );

        // Dismiss onboarding wizard if shown & activate Companion / Voice tab
        await settingsCdp.eval(`(() => {
          const skip = document.getElementById('wiz-skip');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden && skip) skip.click();
          const tab = document.getElementById('cc-tab-companion');
          if (tab) tab.click();
        })()`);

        const initialStatus = await settingsCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('smart-turn-status-line')?.textContent || '').trim();
            return t.includes('BSD-2-Clause') ? t : false;
          })()`,
          15_000,
          "SmartTurn v3 BSD-2-Clause status hydrated",
        );
        expect(initialStatus).toContain("BSD-2-Clause");
        expect(initialStatus).toContain("pipecat-ai/smart-turn-v3");

        // Adjust turn-completion threshold slider to 0.75 (step=0.05) & toggle hold-nod off via real DOM events!
        await settingsCdp.eval(`(() => {
          const slider = document.getElementById('smart-turn-threshold-slider');
          slider.value = '0.75';
          slider.dispatchEvent(new Event('input', { bubbles: true }));
          slider.dispatchEvent(new Event('change', { bubbles: true }));
          const toggle = document.getElementById('smart-turn-hold-nod-toggle');
          toggle.checked = false;
          toggle.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);

        await settingsCdp.waitFor<boolean>(
          `(() => {
            const line = (document.getElementById('smart-turn-status-line')?.textContent || '');
            return line.includes('threshold 0.75') && line.includes('hold nod off');
          })()`,
          15_000,
          "SmartTurn v3 threshold=0.75 and holdNod=off persisted in Settings UI",
        );

        const stAfter = await settingsCdp.eval<SmartTurnStatusView>(
          `window.aichanSettings.smartTurn.getStatus()`,
        );
        expect(stAfter.completeThreshold).toBe(0.75);
        expect(stAfter.holdNodEnabled).toBe(false);
        expect(stAfter.spdxLicense).toBe("BSD-2-Clause");
        expect(
          settingsCdp.pageExceptions,
          `Settings page exceptions: ${stderrLines.join("")}`,
        ).toEqual([]);

        // ── Part 2: Workbench *Tool Catalog & Search* Tab via Live CDP ──
        const workbenchTarget = await waitForCdpTarget(
          cdpPort,
          (t) => t.type === "page" && t.url.includes("workbench.html"),
          20_000,
        );
        const wbWs = workbenchTarget.webSocketDebuggerUrl;
        if (!wbWs) throw new Error("Missing Workbench CDP websocket URL");
        wbCdp = await LoopbackCdpClient.connect(wbWs);

        await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.toolCatalog &&
            document.getElementById('tab-tool-catalog') &&
            document.getElementById('panel-tool-catalog') &&
            !document.getElementById('wb-subtitle')?.textContent.includes('Loading')
          )`,
          20_000,
          "Workbench Tool Catalog & Search tab available",
        );

        await wbCdp.eval(`document.getElementById('tab-tool-catalog').click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(
            document.getElementById('tool-catalog-summary') &&
            document.getElementById('tool-catalog-prefix-budget') &&
            document.getElementById('tool-catalog-search-input') &&
            !document.getElementById('panel-tool-catalog').hidden
          )`,
          15_000,
          "Workbench Tool Catalog & Search panel hydrated",
        );

        const budgetText = await wbCdp.eval<string>(
          `(document.getElementById('tool-catalog-prefix-budget')?.textContent || '').trim()`,
        );
        expect(budgetText).toContain(`/ ${MAX_TIER0_PREFIX_TOKENS} tokens`);

        const msg0Text = await wbCdp.eval<string>(
          `(document.getElementById('tool-catalog-messages0-badge')?.textContent || '').trim()`,
        );
        expect(msg0Text).toContain("messages[0] mutations: 0");

        // Perform interactive live BM25 + TDWA search in Workbench UI
        await wbCdp.eval(`(() => {
          const inp = document.getElementById('tool-catalog-search-input');
          inp.value = 'remember memory note';
          document.getElementById('tool-catalog-search-btn').click();
        })()`);

        const searchMeta = await wbCdp.waitFor<string | false>(
          `(() => {
            const m = (document.getElementById('tool-catalog-search-meta')?.textContent || '').trim();
            return m.includes('remember memory note') ? m : false;
          })()`,
          15_000,
          "Workbench Tool Catalog live BM25+TDWA search results rendered",
        );
        expect(searchMeta).toContain("match(es)");

        const bridgeSnap = await wbCdp.eval<ToolCatalogSnapshotView>(
          `window.workbench.toolCatalog.sync()`,
        );
        expect(bridgeSnap.withinPrefixBudget).toBe(true);
        expect(bridgeSnap.tier0PrefixTokensEstimate).toBeLessThan(MAX_TIER0_PREFIX_TOKENS);
        expect(bridgeSnap.messages0Mutations).toBe(0);

        const bridgeSearch = await wbCdp.eval<ToolCatalogSearchResponse>(
          `window.workbench.toolCatalog.search({ query: "search web", topK: 4 })`,
        );
        expect(bridgeSearch.hits.length).toBeGreaterThan(0);
        expect(bridgeSearch.hits[0]?.policyBadge.label.length).toBeGreaterThan(0);

        expect(wbCdp.pageExceptions, `Workbench page exceptions: ${stderrLines.join("")}`).toEqual([]);
      } finally {
        wbCdp?.close();
        settingsCdp?.close();
        stageCdp.close();
      }
    },
    testLimit(120_000),
  );
});

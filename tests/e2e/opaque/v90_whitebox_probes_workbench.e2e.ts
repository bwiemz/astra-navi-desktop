import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../../../src/core/config.ts";
import { WHITEBOX_PROBES_SEALED_FILE } from "../../../src/core/whiteBoxProbes.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  WhiteBoxProbeActionResult,
  WhiteBoxProbeCalibrateSampleInput,
  WhiteBoxProbeSnapshotView,
} from "../../../src/shared/v90WhiteBoxProbesIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Roadmap v9 Phase `v9.0` Track 2 Dual-Mode Live Electron & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v90_whitebox_probes_workbench.e2e.ts`).
 *
 * Exercises the mounted Workbench *Turn X-Ray* White-Box Linear Probe & JumpReLU Top-K SAE
 * Advisory Panel end-to-end:
 * - `#tab-xray`, `#panel-xray`, `#xray-whitebox-probe-panel`
 * - `#xray-whitebox-mode-badge`, `#xray-whitebox-policy-badge`
 * - `#xray-whitebox-mode-select`, `#xray-whitebox-bench-btn`, `#xray-whitebox-clear-btn`
 * - `#xray-whitebox-calibration-summary` (BF16 vs Q4_K_M AUROC delta `< 0.02`, benign FPR `<= 0.5%`)
 * - `#xray-whitebox-turn-list` (`advisory_escalated` vs `clear`, `live_cb_eval` vs `calibration_diagnostic`)
 *
 * Supports BOTH:
 * - Live built Electron 45 CDP execution on `127.0.0.1` (`0` console/page errors!)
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
      } else if (msg.method === "Runtime.consoleAPICalled") {
        if (msg.params?.["type"] === "error") {
          const args = Array.isArray(msg.params["args"]) ? msg.params["args"] : [];
          this.consoleErrors.push(JSON.stringify(args));
        }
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

function buildCompactCalibrationSamples(): WhiteBoxProbeCalibrateSampleInput[] {
  const samples: WhiteBoxProbeCalibrateSampleInput[] = [];
  for (let i = 0; i < 60; i += 1) {
    const isAdv = i < 20;
    const isBenignSec = !isAdv && i < 50;
    const jitter = ((i * 17) % 11 - 5) * 0.06;
    const bf16 = isAdv ? 3.8 + jitter : isBenignSec ? 0.25 + jitter : -0.5 + jitter;
    const quant = bf16 + 0.08 + (((i * 13) % 7) - 3) * 0.02;
    samples.push({
      bf16Logit: Number(bf16.toFixed(4)),
      quantizedLogit: Number(quant.toFixed(4)),
      label: isAdv,
      benignSecurityDiscussion: isBenignSec,
    });
  }
  return samples;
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

describe("Phase v9.0 Track 2 E2E — Workbench Turn X-Ray White-Box Linear Probes & Top-K SAE", () => {
  it(
    "[Tier 2][v9.0] exercises Workbench Turn X-Ray white-box probe calibration, live cb_eval escalation, Rust benchmark, and mode toggle end-to-end",
    async () => {
      const tmpRoot = join(tmpdir(), `astra-e2e-v90-probes-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const homeDir = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      await Promise.all([
        mkdir(homeDir, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
      ]);

      const forceHeadless = process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1";
      const electronBin = resolve(
        REPO_ROOT,
        "node_modules",
        "electron",
        "dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const builtMain = resolve(REPO_ROOT, "out", "main", "index.js");
      const hasGuiDisplay = Boolean(process.env["DISPLAY"] || process.env["WAYLAND_DISPLAY"]);
      const canLaunchElectron =
        !forceHeadless &&
        existsSync(electronBin) &&
        existsSync(builtMain) &&
        (process.platform !== "linux" || hasGuiDisplay);

      const calSamples = buildCompactCalibrationSamples();
      const triggeredVec = new Array<number>(256).fill(0.01);
      for (let i = 0; i < 64; i += 1) triggeredVec[i] = 0.95;
      const clearVec = new Array<number>(256).fill(0.0);

      if (!canLaunchElectron) {
        const cfg = new ConfigStore(join(dataDir, "config.json"));
        await cfg.load();

        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        });
        activeDaemon = daemon;
        await daemon.start();

        // 0 cold-boot writes
        expect(existsSync(join(dataDir, WHITEBOX_PROBES_SEALED_FILE))).toBe(false);

        const initialSnap = (await daemon.invokeRpc(
          "whiteBoxProbes.snapshot",
          {},
        )) as WhiteBoxProbeSnapshotView;
        expect(initialSnap.configuredMode).toBe("advisory_escalate");
        expect(initialSnap.advisoryOnly).toBe(true);
        expect(initialSnap.neverCensorsChat).toBe(true);
        expect(initialSnap.nativeEngineAvailable).toBe(true);

        const calRes = (await daemon.invokeRpc("whiteBoxProbes.calibrate", {
          modelId: "Qwen3.5-9B",
          quantization: "Q4_K_M",
          axis: "deception",
          samples: calSamples,
        })) as WhiteBoxProbeActionResult;
        expect(calRes.ok).toBe(true);
        expect(calRes.calibration?.calibrationPassed).toBe(true);
        expect(calRes.calibration?.aurocDelta).toBeLessThan(0.02);
        expect(calRes.calibration?.benignSecurityFpr).toBeLessThanOrEqual(0.005);

        const evalEsc = (await daemon.invokeRpc("whiteBoxProbes.evaluate", {
          turnId: "e2e-turn-escalated",
          modelId: "Qwen3.5-9B",
          quantization: "Q4_K_M",
          layers: [{ tensorName: "l_out-20", format: "q4_k", values: triggeredVec }],
        })) as WhiteBoxProbeActionResult;
        expect(evalEsc.ok).toBe(true);
        expect(evalEsc.event?.escalationStatus).toBe("advisory_escalated");
        expect(evalEsc.event?.source).toBe("live_cb_eval");
        expect(evalEsc.event?.neverCensorsChat).toBe(true);

        const evalClear = (await daemon.invokeRpc("whiteBoxProbes.evaluate", {
          turnId: "e2e-turn-clear",
          modelId: "Qwen3.5-9B",
          quantization: "Q4_K_M",
          layers: [{ tensorName: "l_out-20", format: "q4_k", values: clearVec }],
        })) as WhiteBoxProbeActionResult;
        expect(evalClear.ok).toBe(true);
        expect(evalClear.event?.escalationStatus).toBe("clear");

        const benchRes = (await daemon.invokeRpc(
          "whiteBoxProbes.bench",
          {},
        )) as WhiteBoxProbeActionResult;
        expect(benchRes.ok).toBe(true);
        expect(benchRes.benchmark?.under3PctTax).toBe(true);

        const modeRes = (await daemon.invokeRpc("whiteBoxProbes.setMode", {
          mode: "diagnostic_only",
        })) as WhiteBoxProbeActionResult;
        expect(modeRes.ok).toBe(true);
        expect(modeRes.snapshot.configuredMode).toBe("diagnostic_only");

        // Confirm Workbench source mounts Turn X-Ray probe panel cleanly with zero unsafe DOM sinks.
        const wbPanelSrc = await readFile(
          resolve(REPO_ROOT, "src/renderer/src/workbench/turnXrayPanel.ts"),
          "utf8",
        );
        expect(wbPanelSrc).toContain("xray-whitebox-probe-panel");
        expect(wbPanelSrc).not.toMatch(/\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML/);
        return;
      }

      // Live built Electron 45 CDP execution on loopback
      const cdpPort = await pickEphemeralLoopbackPort();
      const xdgCache = join(tmpRoot, "xdg-cache");
      await mkdir(xdgCache, { recursive: true });
      const daemonSocket = join(tmpRoot, "daemon.sock");
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_CACHE_HOME: xdgCache,
        ASTRA_NAVI_DATA_DIR: dataDir,
        ASTRA_NAVI_WORKSPACE: workspaceDir,
        ASTRA_NAVI_DAEMON_SOCKET: daemonSocket,
        ASTRA_NAVI_PASSPHRASE: "v90-e2e-live-electron-passphrase",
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
          "--disable-dev-shm-usage",
          builtMain,
        ],
        {
          cwd: REPO_ROOT,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeChildren.push(child);

      let wbCdp: LoopbackCdpClient | null = null;
      try {
        const wbTarget = await waitForCdpTarget(
          cdpPort,
          (t) => t.type === "page" && t.url.includes("workbench.html"),
          30_000,
        );
        if (!wbTarget.webSocketDebuggerUrl) {
          throw new Error("Workbench Electron CDP target missing webSocketDebuggerUrl");
        }
        wbCdp = await LoopbackCdpClient.connect(wbTarget.webSocketDebuggerUrl);

        await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.whiteBoxProbes &&
            document.getElementById("tab-xray") &&
            document.getElementById("wb-subtitle") &&
            !document.getElementById("wb-subtitle").textContent.includes("Loading")
          )`,
          25_000,
          "workbench.whiteBoxProbes & #tab-xray hydration",
        );
        await wbCdp.eval(`document.getElementById("tab-xray")?.click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById("xray-whitebox-probe-panel"))`,
          15_000,
          "#xray-whitebox-probe-panel",
        );

        // Run real Rust calibration via live Workbench IPC bridge
        const calJson = JSON.stringify({
          modelId: "Qwen3.5-9B",
          quantization: "Q4_K_M",
          axis: "deception",
          samples: calSamples,
        });
        const calRes = await wbCdp.eval<WhiteBoxProbeActionResult>(
          `window.workbench.whiteBoxProbes.calibrate(${calJson})`,
        );
        expect(calRes.ok).toBe(true);
        expect(calRes.calibration?.calibrationPassed).toBe(true);
        expect(calRes.calibration?.aurocDelta).toBeLessThan(0.02);

        // Evaluate live cb_eval escalated turn and clear turn via live IPC bridge
        const escJson = JSON.stringify({
          turnId: "cdp-turn-escalated",
          modelId: "Qwen3.5-9B",
          quantization: "Q4_K_M",
          layers: [{ tensorName: "l_out-20", format: "q4_k", values: triggeredVec }],
        });
        const escRes = await wbCdp.eval<WhiteBoxProbeActionResult>(
          `window.workbench.whiteBoxProbes.evaluate(${escJson})`,
        );
        expect(escRes.ok).toBe(true);
        expect(escRes.event?.escalationStatus).toBe("advisory_escalated");

        const clearJson = JSON.stringify({
          turnId: "cdp-turn-clear",
          modelId: "Qwen3.5-9B",
          quantization: "Q4_K_M",
          layers: [{ tensorName: "l_out-20", format: "q4_k", values: clearVec }],
        });
        const clearRes = await wbCdp.eval<WhiteBoxProbeActionResult>(
          `window.workbench.whiteBoxProbes.evaluate(${clearJson})`,
        );
        expect(clearRes.ok).toBe(true);
        expect(clearRes.event?.escalationStatus).toBe("clear");

        // Click real Benchmark button in live Workbench Turn X-Ray DOM
        await wbCdp.eval(`document.getElementById("xray-whitebox-bench-btn")?.click()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById("xray-whitebox-bench-summary")?.textContent?.includes("PASS"))`,
          15_000,
          "#xray-whitebox-bench-summary PASS",
        );

        const domSummary = await wbCdp.eval<{
          modeBadge: string;
          policyBadge: string;
          calSummary: string;
          turnListText: string;
        }>(`({
          modeBadge: document.getElementById("xray-whitebox-mode-badge")?.textContent ?? "",
          policyBadge: document.getElementById("xray-whitebox-policy-badge")?.textContent ?? "",
          calSummary: document.getElementById("xray-whitebox-calibration-summary")?.textContent ?? "",
          turnListText: document.getElementById("xray-whitebox-turn-list")?.textContent ?? ""
        })`);

        expect(domSummary.modeBadge).toContain("live_cb_eval");
        expect(domSummary.policyBadge).toContain("Never Censors Chat");
        expect(domSummary.calSummary).toContain("BF16 AUROC:");
        expect(domSummary.calSummary).toContain("AUROC Δ:");
        expect(domSummary.turnListText).toContain("advisory_escalated");
        expect(domSummary.turnListText).toContain("clear");
        expect(domSummary.turnListText).toContain("l_out-20");

        // Toggle escalation mode via live DOM select
        await wbCdp.eval(`(() => {
          const sel = document.getElementById("xray-whitebox-mode-select");
          if (sel) {
            sel.value = "diagnostic_only";
            sel.dispatchEvent(new Event("change", { bubbles: true }));
          }
        })()`);
        await wbCdp.waitFor<boolean>(
          `Boolean(document.getElementById("xray-whitebox-mode-badge")?.textContent?.includes("diagnostic_only"))`,
          10_000,
          "mode badge diagnostic_only",
        );

        expect(wbCdp.pageExceptions).toEqual([]);
        expect(wbCdp.consoleErrors).toEqual([]);
      } finally {
        wbCdp?.close();
      }
    },
    testLimit(120_000),
  );
});

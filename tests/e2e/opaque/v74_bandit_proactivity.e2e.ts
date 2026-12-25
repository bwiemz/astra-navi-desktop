import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditInterruptionRecordZeroPii,
  INTERRUPTION_LOG_SEALED_FILE,
} from "../../../src/core/interruptionTelemetry.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type { ProactivityV7SnapshotView } from "../../../src/shared/v74ProactivityIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { openSettingsPages } from "../helpers/settingsPages.ts";

/**
 * Phase v7.4 Track 1 Dual-Mode Live Electron & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v74_bandit_proactivity.e2e.ts`).
 *
 * Exercises Settings *Proactivity & Adaptation* (`#slot-proactivity-adaptation`,
 * `#proactivity-adaptation-root`, `#proactivity-policy-badge`, `#proactivity-drope-bounds`,
 * `#proactivity-epsilon-select`, `#proactivity-hard-blocks`, `#proactivity-reward-table`,
 * `#proactivity-evaluate-btn`, `#proactivity-reset-btn`, `#proactivity-status-line`)
 * end-to-end across BOTH:
 *   - Mode A: Live built Electron 45 CDP execution on `127.0.0.1`
 *   - Mode B: Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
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

describe("Phase v7.4 Track 1 Dual-Mode E2E: Settings Proactivity & Adaptation (DR-OPE Bandit + 1-Click Reset)", () => {
  it(
    "[Tier 2][v7.4] exercises DR-OPE bandit inspection, anti-manipulation transparency, bounded epsilon, and 1-click policy reset end-to-end",
    async () => {
      const electronBin = resolve(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const mainEntry = resolve(REPO_ROOT, "out/main/index.js");
      const preloadSettings = resolve(REPO_ROOT, "out/preload/settings.cjs");
      const rendererSettings = resolve(REPO_ROOT, "out/renderer/settings.html");

      expect(existsSync(mainEntry), "Built out/main/index.js must exist").toBe(true);
      expect(existsSync(preloadSettings), "Built out/preload/settings.cjs must exist").toBe(true);
      expect(existsSync(rendererSettings), "Built out/renderer/settings.html must exist").toBe(true);
      expect(existsSync(resolve(REPO_ROOT, "out/preload/chunks"))).toBe(false);

      const [settingsPreloadSrc, settingsHtml] = await Promise.all([
        readFile(preloadSettings, "utf8"),
        readFile(rendererSettings, "utf8"),
      ]);
      expect(settingsPreloadSrc).toContain("settings:proactivity-v7-snapshot");
      expect(settingsPreloadSrc).toContain("settings:proactivity-v7-train");
      expect(settingsPreloadSrc).toContain("settings:proactivity-v7-reset");
      expect(settingsPreloadSrc).toContain("settings:proactivity-v7-set-epsilon");
      expect(settingsHtml).toContain("slot-proactivity-adaptation");

      const tmpRoot = join(tmpdir(), `astra-v74-proact-e2e-${Date.now()}-${process.pid}`);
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
          encryptionPassphrase: "v74-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const telemetry = daemon.getInterruptionTelemetry();
        expect(telemetry).not.toBeNull();
        const proact = daemon.getProactivityV7();
        const initialSnap = await proact.getSnapshot();
        expect(initialSnap.vaultLocked).toBe(false);
        expect(initialSnap.activePolicy).toBe("v4_heuristic_fallback");
        expect(initialSnap.schemaVersion).toBe(2);
        expect(initialSnap.maxExplorationEpsilon).toBe(0.05);
        expect(initialSnap.mirrorGainCeiling).toBe(0.35);
        expect(initialSnap.antiManipulationRewards).toHaveLength(5);

        // Seed zero-PII Schema v2 traces into sealed interruption-log.enc
        if (!telemetry) throw new Error("telemetry store was not initialized");
        let ts = Date.parse("2026-12-10T09:00:00.000Z");
        for (let i = 0; i < 120; i += 1) {
          const mod = i % 10;
          if (mod === 9) {
            ts += 30 * 60_000;
            const hb = await telemetry.recordInterruption({
              triggerKind: "PrivateSecretTitle.docx build",
              foregroundApp: "Cyberpunk 2077",
              gameModeActive: true,
              attentionState: "gaming",
              decision: "queue_digest",
              actionPropensity: 0.05, // Forced to 1.0 by invariant!
              explorationDecision: true,
              channelOptionsMask: ["desktop", "overlay", "xr_hud"],
              postDeliveryResolution: "dismissed",
              nowMs: ts,
            });
            expect(hb.actionPropensity).toBe(1.0);
            expect(hb.explorationDecision).toBe(false);
            expect(auditInterruptionRecordZeroPii(hb).passed).toBe(true);
            continue;
          }
          const welcome = mod < 4;
          ts += welcome ? 40 * 60_000 : 25 * 60_000;
          await telemetry.recordInterruption({
            triggerCategory: welcome ? "build_result" : "proactive_checkin",
            foregroundAppCategory: welcome ? "terminal" : "media_creative",
            gameModeActive: false,
            attentionState: "idle_at_desk",
            decision: "deliver_desktop",
            actionPropensity: i % 20 === 0 ? 0.05 : 0.95,
            explorationDecision: i % 20 === 0,
            channelOptionsMask: ["desktop", "overlay", "phone", "watch", "room_voice_pe", "xr_hud"],
            postDeliveryResolution: welcome ? "task_acted" : mod === 5 ? "silenced" : "dismissed",
            urgencyScore: welcome ? 0.78 : 0.25,
            nowMs: ts,
          });
        }

        // Verify zero plaintext bytes on disk
        expect(existsSync(join(dataDir, "interruption-log.json"))).toBe(false);
        const encRaw = await readFile(join(dataDir, INTERRUPTION_LOG_SEALED_FILE), "utf8");
        expect(encRaw).not.toContain("PrivateSecretTitle");

        // Evaluate DR-OPE bandit -> graduates strictly over v4_heuristic_fallback
        const trainRes = await proact.trainAndEvaluate();
        expect(trainRes.ok).toBe(true);
        expect(trainRes.code).toBe("BANDIT_GRADUATED");
        expect(trainRes.snapshot.banditPolicyId).toBe("dr_ope_contextual_bandit_v74");
        expect(trainRes.snapshot.drOpe.graduated).toBe(true);
        expect(trainRes.snapshot.drOpe.utilityLcb).toBeGreaterThan(0.01);
        expect(trainRes.snapshot.drOpe.falseInterruptionDropLcb).toBeGreaterThan(0.01);

        // Toggle bounded epsilon
        const epsZero = await proact.setExplorationEpsilon(0);
        expect(epsZero.ok).toBe(true);
        expect(epsZero.snapshot.explorationEpsilon).toBe(0);
        const epsCap = await proact.setExplorationEpsilon(0.25);
        expect(epsCap.ok).toBe(true);
        expect(epsCap.snapshot.explorationEpsilon).toBe(0.05);

        // 1-click Reset Learned Proactivity Policy -> reverts immediately to v4_heuristic_fallback
        const resetRes = await proact.resetPolicy("e2e_headless_reset");
        expect(resetRes.ok).toBe(true);
        expect(resetRes.code).toBe("POLICY_RESET");
        expect(resetRes.snapshot.activePolicy).toBe("v4_heuristic_fallback");
        expect(resetRes.snapshot.banditPolicyId).toBe("v4_heuristic_fallback");
        expect(resetRes.snapshot.rollbackStatus.lastResetAt).toBeTruthy();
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
        ASTRA_NAVI_PASSPHRASE: "v74-e2e-live-electron-passphrase",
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
      const stageWs = stageTarget.webSocketDebuggerUrl;
      if (!stageWs) throw new Error("Missing Stage CDP websocket URL");
      const stageCdp = await LoopbackCdpClient.connect(stageWs);

      let settingsCdp: LoopbackCdpClient | null = null;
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

        await openSettingsPages(settingsCdp, "hearing");
        // Wait for full Settings ESM hydration & Proactivity panel mount
        await settingsCdp.waitFor<boolean>(
          `Boolean(
            window.aichanSettings &&
            window.aichanSettings.proactivityV7 &&
            document.getElementById('proactivity-adaptation-root') &&
            document.getElementById('proactivity-policy-badge') &&
            document.getElementById('proactivity-drope-bounds') &&
            document.getElementById('proactivity-epsilon-select') &&
            document.getElementById('proactivity-reward-table') &&
            document.getElementById('proactivity-evaluate-btn') &&
            document.getElementById('proactivity-reset-btn')
          )`,
          20_000,
          "Settings Proactivity & Adaptation panel mounted",
        );

        await settingsCdp.eval(`(() => {
          const skip = document.getElementById('wiz-skip');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden && skip) skip.click();
        })()`);

        // Wait for initial IPC snapshot hydration
        const hydratedPolicy = await settingsCdp.waitFor<string | false>(
          `(() => {
            const st = (document.getElementById('proactivity-status-line')?.textContent || '').trim();
            return st.includes('schema v2') && st.includes('v4_heuristic_fallback') ? st : false;
          })()`,
          15_000,
          "Proactivity & Adaptation schema v2 snapshot hydrated",
        );
        expect(hydratedPolicy).toContain("v4_heuristic_fallback");

        // Verify anti-manipulation reward transparency table renders all 5 exact weights
        const rewardTableText = await settingsCdp.eval<string>(
          `(document.getElementById('proactivity-reward-table')?.textContent || '')`,
        );
        expect(rewardTableText).toContain("task_acted");
        expect(rewardTableText).toContain("+1.0");
        expect(rewardTableText).toContain("acknowledged_brief");
        expect(rewardTableText).toContain("+0.4");
        expect(rewardTableText).toContain("ignored");
        expect(rewardTableText).toContain("-0.2");
        expect(rewardTableText).toContain("dismissed");
        expect(rewardTableText).toContain("-1.0");
        expect(rewardTableText).toContain("silenced");
        expect(rewardTableText).toContain("-2.0");

        // Change bounded exploration rate to 0.00 via real DOM change event
        await settingsCdp.eval(`(() => {
          const sel = document.getElementById('proactivity-epsilon-select');
          sel.value = '0';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);

        await settingsCdp.waitFor<boolean>(
          `(() => {
            const badge = document.getElementById('proactivity-epsilon-badge')?.textContent || '';
            return badge.includes('0.00');
          })()`,
          15_000,
          "Exploration epsilon updated to 0.00 via IPC",
        );

        // Click "Evaluate DR-OPE Bandit" button via real DOM click
        await settingsCdp.eval(`document.getElementById('proactivity-evaluate-btn').click()`);
        await settingsCdp.waitFor<boolean>(
          `(() => {
            const st = document.getElementById('proactivity-status-line')?.textContent || '';
            return st.includes('v4_heuristic_fallback');
          })()`,
          15_000,
          "Evaluate DR-OPE Bandit click completed",
        );

        // Click 1-click "Reset Learned Proactivity Policy" button via real DOM click
        await settingsCdp.eval(`document.getElementById('proactivity-reset-btn').click()`);
        await settingsCdp.waitFor<boolean>(
          `(() => {
            const st = document.getElementById('proactivity-status-line')?.textContent || '';
            return st.includes('Reset learned proactivity policy to v4_heuristic_fallback');
          })()`,
          15_000,
          "1-click Reset Learned Proactivity Policy confirmed in DOM",
        );

        const finalSnap = await settingsCdp.eval<ProactivityV7SnapshotView>(
          `window.aichanSettings.proactivityV7.snapshot()`,
        );
        expect(finalSnap.vaultLocked).toBe(false);
        expect(finalSnap.schemaVersion).toBe(2);
        expect(finalSnap.activePolicy).toBe("v4_heuristic_fallback");
        expect(finalSnap.banditPolicyId).toBe("v4_heuristic_fallback");
        expect(finalSnap.explorationEpsilon).toBe(0);
        expect(finalSnap.maxExplorationEpsilon).toBe(0.05);
        expect(finalSnap.mirrorGainCeiling).toBe(0.35);
        expect(finalSnap.rollbackStatus.lastResetAt).toBeTruthy();

        expect(
          settingsCdp.pageExceptions,
          `Settings page exceptions: ${stderrLines.join("")}`,
        ).toEqual([]);
      } finally {
        settingsCdp?.close();
        stageCdp.close();
      }
    },
    testLimit(90_000),
  );
});

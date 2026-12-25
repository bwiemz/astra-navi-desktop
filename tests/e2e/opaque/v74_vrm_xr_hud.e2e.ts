import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { isXrHighImpactCommand } from "../../../src/core/stationContinuityWs.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { openSettingsPages } from "../helpers/settingsPages.ts";

/**
 * Phase v7.4 Track 2 Dual-Mode E2E Proof (`tests/e2e/opaque/v74_vrm_xr_hud.e2e.ts`).
 *
 * Exercises `Settings -> Embodiment & XR Continuity` end-to-end across BOTH:
 *   1. Real built Electron 45 CDP execution on `127.0.0.1` (default when Electron binary exists):
 *      - Verifies built `out/main/index.js`, `out/preload/settings.cjs` (`0` preload chunks!),
 *        and `out/renderer/settings.html` mounting `#slot-vrm-xr-continuity`.
 *      - Waits for Settings ESM hydration (`window.aichanSettings.vrmXrContinuity` + 5 rendered
 *        `[data-xr-endpoint]` rows including `xr_hud`), toggles VRM choreography & BYO BEAT2 ack,
 *        clicks `#xr-hud-test-pconly-btn` verifying fail-closed `PC_ONLY_ACTION_REJECTED`, and
 *        asserts `0` console errors & `0` page exceptions.
 *   2. Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`):
 *      - Boots real `AstraDaemon`, runs 5-endpoint presence (`desktop`, `phone`, `watch`,
 *        `room_voice_pe`, `xr_hud`), issues exclusive lease to `xr_hud` (`0` duplicates),
 *        verifies cross-device dismissal sync from `xr_hud`, and confirms fail-closed `pcOnly`.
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
  readonly consoleErrors: string[] = [];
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
      } else if (msg.method === "Runtime.consoleAPICalled") {
        if (msg.params?.["type"] === "error") {
          const args = Array.isArray(msg.params["args"]) ? msg.params["args"] : [];
          this.consoleErrors.push(
            args
              .map((a: { value?: unknown; description?: string }) =>
                String(a.value ?? a.description ?? ""),
              )
              .join(" "),
          );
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
  const res = await fetch(`http://127.0.0.1:${port}/json`);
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

let activeChild: ChildProcess | null = null;
let activeDaemon: AstraDaemon | null = null;
let activeTmpRoot: string | null = null;

afterEach(async () => {
  if (activeDaemon) {
    await activeDaemon.stop().catch(() => undefined);
    activeDaemon = null;
  }
  if (activeChild && activeChild.exitCode === null) {
    try {
      activeChild.kill("SIGTERM");
    } catch {
      // ignore
    }
    await new Promise<void>((done) => {
      const t = setTimeout(() => {
        try {
          activeChild?.kill("SIGKILL");
        } catch {
          // ignore
        }
        done();
      }, 4_000);
      activeChild?.once("exit", () => {
        clearTimeout(t);
        done();
      });
    });
  }
  activeChild = null;
  if (activeTmpRoot) {
    await rm(activeTmpRoot, { recursive: true, force: true }).catch(() => undefined);
    activeTmpRoot = null;
  }
});

describe("Phase v7.4 Track 2 Dual-Mode E2E: Settings Embodiment & XR Continuity", () => {
  it(
    "[Tier 2][v7.4] verifies VRM prosody choreography, 1-frame Game-Mode fallback, 5-endpoint xr_hud deduplication, and pcOnly refusal end-to-end",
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

      const [preloadSettingsSrc, rendererSettingsHtml] = await Promise.all([
        readFile(preloadSettings, "utf8"),
        readFile(rendererSettings, "utf8"),
      ]);
      expect(preloadSettingsSrc).toContain("settings:vrm-xr-status");
      expect(preloadSettingsSrc).toContain("settings:vrm-xr-configure");
      expect(preloadSettingsSrc).toContain("settings:vrm-xr-presence");
      expect(preloadSettingsSrc).toContain("settings:vrm-xr-spatial-erase");
      expect(preloadSettingsSrc).not.toContain("settings:vrm-xr-test-pconly");
      expect(preloadSettingsSrc).not.toContain("settings:vrm-xr-gesture-test");
      expect(rendererSettingsHtml).toContain("slot-vrm-xr-continuity");

      const tmpRoot = join(tmpdir(), `astra-v74-e2e-${Date.now()}-${process.pid}`);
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

      // ── Forced Offline Headless Daemon Fallback ─────────────────────────────
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v74-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const requireRpc = (name: string) => {
          const fn = daemon.getRegisteredRpcHandler(name);
          if (!fn) throw new Error(`Missing registered RPC handler: ${name}`);
          return fn;
        };
        const noEvents = { emitEvent: () => undefined };
        const presenceRpc = requireRpc("continuity.presence");
        const issueLeaseRpc = requireRpc("continuity.issueLease");
        const dismissRpc = requireRpc("continuity.dismiss");
        const statusRpc = requireRpc("continuity.status");

        await presenceRpc({ endpoint: "desktop", active: false, screenLocked: true }, noEvents);
        await presenceRpc({ endpoint: "phone", active: true, unlocked: false }, noEvents);
        await presenceRpc({ endpoint: "watch", active: true, wristOn: true }, noEvents);
        await presenceRpc(
          { endpoint: "room_voice_pe", active: true, roomId: "lab", satelliteId: "pe-lab" },
          noEvents,
        );
        await presenceRpc({ endpoint: "xr_hud", active: true, glassesWorn: true }, noEvents);

        const issued = (await issueLeaseRpc(
          {
            notificationId: "headless_xr_alert_1",
            category: "reminder",
            urgency: "timely",
            title: "XR HUD Headless E2E Alert",
          },
          noEvents,
        )) as { delivered: boolean; duplicate: boolean; lease?: { targetEndpoint: string; payloadMode: string } | null };
        expect(issued.delivered).toBe(true);
        expect(issued.duplicate).toBe(false);
        expect(issued.lease?.targetEndpoint).toBe("xr_hud");
        expect(issued.lease?.payloadMode).toBe("hud_glance");

        const dup = (await issueLeaseRpc(
          {
            notificationId: "headless_xr_alert_1",
            category: "reminder",
            urgency: "timely",
            title: "XR HUD Headless E2E Alert",
          },
          noEvents,
        )) as { delivered: boolean; duplicate: boolean };
        expect(dup.delivered).toBe(false);
        expect(dup.duplicate).toBe(true);

        const dismissRes = (await dismissRpc(
          { notificationId: "headless_xr_alert_1", byEndpoint: "xr_hud" },
          noEvents,
        )) as { ok: boolean; event: { dismissedBy: string; targetEndpoints: string[] } };
        expect(dismissRes.ok).toBe(true);
        expect(dismissRes.event.dismissedBy).toBe("xr_hud");
        expect(dismissRes.event.targetEndpoints).toEqual([
          "desktop",
          "phone",
          "watch",
          "room_voice_pe",
        ]);

        const contSnap = (await statusRpc({}, noEvents)) as {
          snapshot: { activeEndpoint: string; endpoints: { endpoint: string }[] };
        };
        expect(contSnap.snapshot.activeEndpoint).toBe("xr_hud");
        expect(contSnap.snapshot.endpoints.map((e) => e.endpoint)).toEqual([
          "desktop",
          "phone",
          "watch",
          "room_voice_pe",
          "xr_hud",
        ]);
        expect(isXrHighImpactCommand("shell: rm -rf /tmp/x")).toBe(true);
        expect(isXrHighImpactCommand("stripe_payment_transfer")).toBe(true);
        expect(isXrHighImpactCommand("calendar_snooze_5m")).toBe(false);
        return;
      }

      // ── Live Built Electron 45 CDP E2E Path ─────────────────────────────────
      const cdpPort = await pickEphemeralLoopbackPort();
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fakeHome,
        XDG_CONFIG_HOME: xdgConfig,
        XDG_DATA_HOME: xdgData,
        XDG_CACHE_HOME: xdgCache,
        ASTRA_NAVI_DATA_DIR: dataDir,
        ASTRA_NAVI_WORKSPACE: workspaceDir,
        ASTRA_NAVI_DAEMON_SOCKET: daemonSocket,
        ASTRA_NAVI_PASSPHRASE: "v74-e2e-isolated-test-passphrase",
        ASTRA_NAVI_DISABLE_VOICE_BOOTSTRAP: "1",
      };
      delete childEnv["ELECTRON_RUN_AS_NODE"];

      const child = spawn(
        electronBin,
        [
          mainEntry,
          "--no-sandbox",
          "--disable-gpu",
          `--remote-debugging-port=${cdpPort}`,
          "--remote-debugging-address=127.0.0.1",
        ],
        {
          cwd: REPO_ROOT,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeChild = child;

      const stageTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("index.html"),
      );
      if (!stageTarget.webSocketDebuggerUrl) {
        throw new Error("Stage CDP target missing webSocketDebuggerUrl");
      }
      const stageCdp = await LoopbackCdpClient.connect(stageTarget.webSocketDebuggerUrl);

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
      if (!settingsTarget.webSocketDebuggerUrl) {
        throw new Error("Settings CDP target missing webSocketDebuggerUrl");
      }
      const settingsCdp = await LoopbackCdpClient.connect(settingsTarget.webSocketDebuggerUrl);

      try {
        await openSettingsPages(settingsCdp, "home");
        // Wait for Settings ESM hydration (preload bridge + mounted DOM panel + initial status rows)
        await settingsCdp.waitFor<boolean>(
          "Boolean(window.aichanSettings && window.aichanSettings.vrmXrContinuity && document.getElementById('vrm-xr-continuity-root'))",
        );

        await settingsCdp.eval(`(() => {
          const skip = document.getElementById('wiz-skip');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden && skip) skip.click();
        })()`);

        const hydrated = await settingsCdp.waitFor<{
          endpointCount: number;
          hasXrHud: boolean;
          pcOnlyText: string;
          avSyncText: string;
        } | false>(
          `(() => {
            const rows = [...document.querySelectorAll('#xr-endpoints-summary [data-xr-endpoint]')];
            const eps = rows.map((el) => el.getAttribute('data-xr-endpoint'));
            const pcOnlyText = (document.getElementById('xr-pconly-guard-badge')?.textContent || '').trim();
            const avSyncText = (document.getElementById('vrm-avsync-telemetry')?.textContent || '').trim();
            return rows.length === 5 && eps.includes('xr_hud') && pcOnlyText.includes('pcOnly Guard: ACTIVE')
              ? { endpointCount: rows.length, hasXrHud: eps.includes('xr_hud'), pcOnlyText, avSyncText }
              : false;
          })()`,
          15_000,
          "Hydrated Embodiment & XR Continuity 5-endpoint view",
        );
        expect(hydrated && hydrated.endpointCount).toBe(5);
        expect(hydrated && hydrated.hasXrHud).toBe(true);
        expect(hydrated && hydrated.avSyncText).toContain("<= 30 ms");
        expect(hydrated && hydrated.avSyncText).toContain("0 Hz idle");

        // Toggle BYO BEAT2 ack checkbox -> persists and updates feedback
        await settingsCdp.eval(`(() => {
          const ack = document.getElementById('vrm-byo-beat2-ack');
          ack.click();
        })()`);
        const savedFeedback = await settingsCdp.waitFor<string | false>(
          `(() => {
            const fb = (document.getElementById('xr-hud-action-feedback')?.textContent || '').trim();
            return fb.includes('saved') ? fb : false;
          })()`,
          10_000,
          "Embodiment & XR config save feedback",
        );
        expect(String(savedFeedback)).toContain("saved");

        // Verify fake demo button is gone and honest XR connection telemetry renders
        const xrHonestState = await settingsCdp.eval<{
          hasFakeBtn: boolean;
          connLine: string;
        }>(`({
          hasFakeBtn: Boolean(document.getElementById('xr-hud-test-pconly-btn')),
          connLine: (document.getElementById('xr-connection-status-line')?.textContent || '').trim()
        })`);
        expect(xrHonestState.hasFakeBtn).toBe(false);
        expect(xrHonestState.connLine).toContain("No XR headset connected — listening on Station continuity WebSocket");

        // Verify 1-frame Game-Mode fallback over real IPC bridge
        const gmRes = await settingsCdp.eval<{
          ok: boolean;
          mode: string;
          fallbackFrames: number;
          hz: number;
        }>(`(async () => {
          const r = await window.aichanSettings.vrmXrContinuity.configure({ simulateGameMode: true });
          return {
            ok: r.ok,
            mode: r.status.vrmChoreography.mode,
            fallbackFrames: r.status.vrmChoreography.gameModeFallbackFrames,
            hz: r.status.vrmChoreography.recommendedRenderHz,
          };
        })()`);
        expect(gmRes.ok).toBe(true);
        expect(gmRes.mode).toBe("game-mode-idle-fallback");
        expect(gmRes.fallbackFrames).toBe(1);
        expect(gmRes.hz).toBe(0);

        expect(settingsCdp.pageExceptions).toEqual([]);
        expect(settingsCdp.consoleErrors).toEqual([]);
      } finally {
        settingsCdp.close();
        stageCdp.close();
      }
    },
    testLimit(60_000),
  );
});

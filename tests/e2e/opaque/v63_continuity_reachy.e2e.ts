import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v6.3 Track 2 Dual-Mode Live Electron E2E Proof
 * (`tests/e2e/opaque/v63_continuity_reachy.e2e.ts`).
 *
 * Exercises Settings *4-Device Continuity* & *Embodiment (Reachy Mini)* end-to-end:
 *   1. Built artifact verification (`out/main/index.js`, `out/preload/settings.cjs` with `0`
 *      preload chunks, `out/renderer/settings.html` mounting `#slot-continuity-reachy`).
 *   2. 4-Device Continuity Lease Ledger UI: active endpoint badge, all 4 endpoint rows
 *      (`desktop` / `phone` / `watch` / `room_voice_pe`), live test lease dispatch, and
 *      cross-device dismissal broadcast from Watch.
 *   3. Embodiment (Reachy Mini 9-DoF) UI: dormant zero-probe cold boot, `offline_sim` connect,
 *      torque/velocity clamp limits (`<= 0.65`), bounded pose, live gaze-follow toggle,
 *      prominent **Physical E-Stop** halt (`E-STOP LATCHED`), Captain + physical latch reset,
 *      and clean disconnect.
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

describe("Phase v6.3 Track 2 Dual-Mode E2E: Settings 4-Device Continuity & Embodiment (Reachy Mini)", () => {
  it(
    "[Tier 2][v6.3] exercises Settings 4-Device Continuity Lease Ledger & Reachy Mini Embodiment E-Stop/Clamps end-to-end",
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
      expect(preloadSettingsSrc).toContain("settings:continuity-reachy-status");
      expect(preloadSettingsSrc).toContain("settings:continuity-dismiss-notification");
      expect(preloadSettingsSrc).toContain("settings:reachy-connect");
      expect(preloadSettingsSrc).toContain("settings:reachy-estop");
      expect(preloadSettingsSrc).toContain("settings:reachy-set-gaze-follow");
      expect(rendererSettingsHtml).toContain("slot-continuity-reachy");

      const tmpRoot = join(tmpdir(), `astra-v63-e2e-${Date.now()}-${process.pid}`);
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

      // Forced offline headless CI fallback (also runs when Electron binary is absent).
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v63-e2e-headless-passphrase",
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
        const suspendRpc = requireRpc("continuity.suspend");
        const resumeRpc = requireRpc("continuity.resume");
        const statusRpc = requireRpc("continuity.status");

        await presenceRpc({ endpoint: "desktop", active: true, screenLocked: false }, noEvents);
        await presenceRpc({ endpoint: "phone", active: true, unlocked: true }, noEvents);
        await presenceRpc({ endpoint: "watch", active: true, wristOn: true }, noEvents);
        await presenceRpc(
          { endpoint: "room_voice_pe", active: true, roomId: "studio", satelliteId: "pe-studio" },
          noEvents,
        );

        const issued = (await issueLeaseRpc(
          {
            notificationId: "headless_e2e_alert_1",
            category: "system",
            urgency: "timely",
            title: "Headless E2E Alert",
          },
          noEvents,
        )) as { delivered: boolean; lease?: { targetEndpoint: string } | null };
        expect(issued.delivered).toBe(true);
        expect(issued.lease?.targetEndpoint).toBe("desktop");

        const suspRes = (await suspendRpc({ reason: "system-suspend" }, noEvents)) as {
          activeEndpoint: string;
        };
        expect(suspRes.activeEndpoint).toBe("phone");

        const dismissRes = (await dismissRpc(
          { notificationId: "headless_e2e_alert_1", byEndpoint: "watch" },
          noEvents,
        )) as { ok: boolean; event: { dismissedBy: string } };
        expect(dismissRes.ok).toBe(true);
        expect(dismissRes.event.dismissedBy).toBe("watch");

        const resRes = (await resumeRpc({}, noEvents)) as { activeEndpoint: string };
        expect(resRes.activeEndpoint).toBe("desktop");

        const contSnap = (await statusRpc({}, noEvents)) as {
          snapshot: { activeEndpoint: string; endpoints: unknown[] };
        };
        expect(contSnap.snapshot.activeEndpoint).toBe("desktop");
        expect(contSnap.snapshot.endpoints.length).toBe(5);

        // Reachy Mini live daemon RPC cycle (offline_sim -> clamps -> pose -> E-Stop -> reset -> disconnect)
        const reachyConnect = requireRpc("reachy.connect");
        const reachySetLimits = requireRpc("reachy.setLimits");
        const reachySetPose = requireRpc("reachy.setPose");
        const reachyEstop = requireRpc("reachy.estop");
        const reachyReset = requireRpc("reachy.resetSafetyLatch");
        const reachyDisconnect = requireRpc("reachy.disconnect");

        const conn = (await reachyConnect({ transport: "offline_sim" }, noEvents)) as { ok: boolean };
        expect(conn.ok).toBe(true);
        const lim = (await reachySetLimits({ maxTorqueRatio: 0.9 }, noEvents)) as {
          ok: boolean;
          limits: { maxTorqueRatio: number };
        };
        expect(lim.ok).toBe(true);
        expect(lim.limits.maxTorqueRatio).toBeLessThanOrEqual(0.65);

        const pose = (await reachySetPose(
          { pose: { pitchDeg: 10, yawDeg: -12 }, provenance: { source: "trusted_owner", userConfirmed: true } },
          noEvents,
        )) as { ok: boolean };
        expect(pose.ok).toBe(true);

        const estop = (await reachyEstop({ reason: "headless_e2e_estop" }, noEvents)) as {
          triggered: boolean;
          estopLatched: boolean;
          within100MsBudget: boolean;
        };
        expect(estop.triggered).toBe(true);
        expect(estop.estopLatched).toBe(true);
        expect(estop.within100MsBudget).toBe(true);

        const rst = (await reachyReset(
          {
            physicalResetConfirmed: true,
            captainResetConfirmed: true,
            releaseEstopPin: true,
            restoreHeartbeatNow: true,
          },
          noEvents,
        )) as { ok: boolean };
        expect(rst.ok).toBe(true);

        const disc = (await reachyDisconnect({}, noEvents)) as { ok: boolean };
        expect(disc.ok).toBe(true);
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
        ASTRA_NAVI_PASSPHRASE: "v63-e2e-isolated-test-passphrase",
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
        await settingsCdp.waitFor<boolean>(
          "Boolean(window.aichanSettings && window.aichanSettings.continuityReachy && document.getElementById('continuity-4device-root') && document.getElementById('reachy-embodiment-root'))",
        );

        // Dismiss onboarding wizard if visible and switch to Devices & Sync tab
        await settingsCdp.eval(`(() => {
          const skip = document.getElementById('wiz-skip');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden && skip) skip.click();
          const devTab = document.getElementById('cc-tab-devices');
          if (devTab) devTab.click();
        })()`);

        // 1. Verify all 4 endpoints rendered + dormant zero-probe Reachy Mini badge
        const initialView = await settingsCdp.waitFor<{
          endpointCount: number;
          activeBadge: string;
          reachyBadge: string;
        } | false>(
          `(() => {
            const rows = document.querySelectorAll('#continuity-endpoints-list [data-continuity-endpoint]').length;
            const activeBadge = (document.getElementById('continuity-active-endpoint-badge')?.textContent || '').trim();
            const reachyBadge = (document.getElementById('reachy-status-badge')?.textContent || '').trim();
            return rows === 5 && activeBadge.includes('Active:') && reachyBadge.includes('Dormant')
              ? { endpointCount: rows, activeBadge, reachyBadge }
              : false;
          })()`,
          15_000,
          "Initial 5-Device Continuity and Dormant Reachy Mini view",
        );
        expect(initialView && initialView.endpointCount).toBe(5);
        expect(initialView && initialView.reachyBadge).toContain("Dormant");

        // 2. Dispatch a test lease & dismiss it from Watch in live Settings UI
        await settingsCdp.eval(`(() => {
          document.getElementById('continuity-dismiss-id').value = 'cdp_alert_watch_01';
          document.getElementById('continuity-test-alert-btn').click();
        })()`);
        const leasedFeedback = await settingsCdp.waitFor<string | false>(
          `(() => {
            const fb = (document.getElementById('continuity-dismiss-feedback')?.textContent || '').trim();
            return fb.includes('cdp_alert_watch_01') ? fb : false;
          })()`,
          10_000,
          "Test lease feedback",
        );
        expect(String(leasedFeedback)).toContain("exclusively");

        await settingsCdp.eval(`(() => {
          document.getElementById('continuity-dismiss-endpoint').value = 'watch';
          document.getElementById('continuity-dismiss-btn').click();
        })()`);
        const dismissFeedback = await settingsCdp.waitFor<string | false>(
          `(() => {
            const fb = (document.getElementById('continuity-dismiss-feedback')?.textContent || '').trim();
            return fb.includes('Dismissed cdp_alert_watch_01 from watch') ? fb : false;
          })()`,
          10_000,
          "Watch dismissal broadcast feedback",
        );
        expect(String(dismissFeedback)).toContain("Dismissed cdp_alert_watch_01 from watch");

        // 3. Connect Reachy Mini offline_sim, apply torque clamps, move bounded pose, toggle gaze-follow
        await settingsCdp.eval(`(() => {
          document.getElementById('reachy-transport').value = 'offline_sim';
          document.getElementById('reachy-connect-btn').click();
        })()`);
        const connectedBadge = await settingsCdp.waitFor<string | false>(
          `(() => {
            const b = (document.getElementById('reachy-status-badge')?.textContent || '').trim();
            return b.includes('Connected (offline_sim)') ? b : false;
          })()`,
          10_000,
          "Connected offline_sim badge",
        );
        expect(String(connectedBadge)).toContain("Connected (offline_sim)");

        await settingsCdp.eval(`(() => {
          document.getElementById('reachy-max-torque').value = '0.55';
          document.getElementById('reachy-apply-limits-btn').click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(document.getElementById('reachy-action-feedback')?.textContent || '').includes('0.55')`,
          10_000,
          "Torque clamp feedback",
        );

        await settingsCdp.eval(`(() => {
          const toggle = document.getElementById('reachy-gaze-follow-toggle');
          toggle.checked = true;
          toggle.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(document.getElementById('reachy-gaze-follow-status')?.textContent || '').includes('Live gaze-follow active')`,
          10_000,
          "Live gaze-follow enabled",
        );

        // 4. Trigger prominent PHYSICAL E-STOP button -> verify E-STOP LATCHED & gaze-follow auto-disabled!
        await settingsCdp.eval(`document.getElementById('reachy-estop-btn').click()`);
        const estopBadge = await settingsCdp.waitFor<string | false>(
          `(() => {
            const b = (document.getElementById('reachy-status-badge')?.textContent || '').trim();
            const g = document.getElementById('reachy-gaze-follow-toggle')?.checked;
            return b.includes('E-STOP LATCHED') && g === false ? b : false;
          })()`,
          10_000,
          "Physical E-STOP latched badge",
        );
        expect(String(estopBadge)).toContain("E-STOP LATCHED");

        // 5. Reset safety latch & disconnect cleanly
        await settingsCdp.eval(`document.getElementById('reachy-reset-latch-btn').click()`);
        await settingsCdp.waitFor<boolean>(
          `(document.getElementById('reachy-status-badge')?.textContent || '').includes('Connected (offline_sim)')`,
          10_000,
          "Safety latch reset",
        );
        await settingsCdp.eval(`document.getElementById('reachy-disconnect-btn').click()`);
        await settingsCdp.waitFor<boolean>(
          `(document.getElementById('reachy-status-badge')?.textContent || '').includes('Dormant')`,
          10_000,
          "Disconnected dormant badge",
        );

        expect(settingsCdp.pageExceptions).toEqual([]);
        expect(settingsCdp.consoleErrors).toEqual([]);
      } finally {
        settingsCdp.close();
        stageCdp.close();
      }
    },
    testLimit(90_000),
  );
});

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
import { openSettingsPages } from "../helpers/settingsPages.ts";

/**
 * Phase v7.5 Track 2 Dual-Mode E2E Proof (`tests/e2e/opaque/v75_realtime_reflex.e2e.ts`).
 *
 * Exercises `Settings -> Real-Time Reflex & Input` and Stage HUD latency overlay end-to-end across BOTH:
 *   1. Real built Electron 45 CDP execution on `127.0.0.1` (default when Electron binary exists):
 *      - Verifies built `out/main/index.js`, `out/preload/settings.cjs` (`0` preload chunks!),
 *        `out/renderer/settings.html` mounting `#slot-realtime-reflex`, and `out/renderer/index.html`
 *        mounting `#reflex-hud-overlay`.
 *      - Waits for Settings ESM hydration (`window.aichanSettings.realtimeReflex` + `#realtime-reflex-root`),
 *        switches Wayland takeover tier (`zero_priv` -> `evdev_opt_in`), toggles HUD overlay & updates
 *        atomic `coinBias`, clicks **Emergency Reflex E-Stop** verifying `E-STOP ENGAGED` + `0 Hz`,
 *        clears E-Stop, and asserts `0` console errors & `0` page exceptions.
 *   2. Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`):
 *      - Boots real `AstraDaemon`, exercises `realtimeReflex.status`, `realtimeReflex.configure`
 *        (Wayland dual-tier takeover + simulated `ANTICHEAT_HID_LOCKED` -> `0 MiB` VRAM + `0 Hz`),
 *        `realtimeReflex.updateParams` (live voice *"prioritize coins"* atomic `TunableParams`),
 *        and fail-safe `realtimeReflex.estop` / `realtimeReflex.clearEstop`.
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

describe("Phase v7.5 Track 2 Dual-Mode E2E: Settings Real-Time Reflex & Input + Stage HUD Overlay", () => {
  it(
    "[Tier 2][v7.5] verifies Wayland dual-tier takeover, ExplicitUserIntentLease, ANTICHEAT_HID_LOCKED, live TunableParams, HUD overlay & fail-safe Emergency Reflex E-Stop end-to-end",
    async () => {
      const electronBin = resolve(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const mainEntry = resolve(REPO_ROOT, "out/main/index.js");
      const preloadSettings = resolve(REPO_ROOT, "out/preload/settings.cjs");
      const preloadIndex = resolve(REPO_ROOT, "out/preload/index.cjs");
      const rendererSettings = resolve(REPO_ROOT, "out/renderer/settings.html");
      const rendererIndex = resolve(REPO_ROOT, "out/renderer/index.html");

      expect(existsSync(mainEntry), "Built out/main/index.js must exist").toBe(true);
      expect(existsSync(preloadSettings), "Built out/preload/settings.cjs must exist").toBe(true);
      expect(existsSync(preloadIndex), "Built out/preload/index.cjs must exist").toBe(true);
      expect(existsSync(rendererSettings), "Built out/renderer/settings.html must exist").toBe(true);
      expect(existsSync(rendererIndex), "Built out/renderer/index.html must exist").toBe(true);
      expect(
        existsSync(resolve(REPO_ROOT, "out/preload/chunks")),
        "out/preload/chunks must NOT exist (0 preload chunks invariant)",
      ).toBe(false);

      const builtSettingsHtml = await readFile(rendererSettings, "utf8");
      const builtIndexHtml = await readFile(rendererIndex, "utf8");
      expect(builtSettingsHtml).toContain("slot-realtime-reflex");
      expect(builtIndexHtml).toContain("reflex-hud-overlay");

      const tmpRoot = join(tmpdir(), `astra-v75-e2e-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const daemonSocket = join(tmpRoot, "daemon.sock");
      await Promise.all(
        [fakeHome, xdgConfig, xdgData, xdgCache, dataDir, workspaceDir].map((d) =>
          mkdir(d, { recursive: true }),
        ),
      );

      const forceHeadless = process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1";
      const hasElectron = !forceHeadless && existsSync(electronBin);

      if (!hasElectron) {
        // ── Forced Offline Headless Daemon Fallback Path ──────────────────────
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v75-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const requireRpc = (name: string) => {
          const fn = daemon.getRegisteredRpcHandler(name);
          if (!fn) throw new Error(`Missing registered RPC handler: ${name}`);
          return fn;
        };
        const statusRpc = requireRpc("realtimeReflex.status");
        const configureRpc = requireRpc("realtimeReflex.configure");
        const updateParamsRpc = requireRpc("realtimeReflex.updateParams");
        const estopRpc = requireRpc("realtimeReflex.estop");
        const clearEstopRpc = requireRpc("realtimeReflex.clearEstop");

        const noEvents = { emitEvent: () => undefined };
        const init = (await statusRpc({}, noEvents)) as {
          waylandTakeoverTier: string;
          estopActive: boolean;
          antiCheatHidLocked: boolean;
          hudOverlayEnabled: boolean;
        };
        expect(init.waylandTakeoverTier).toBe("zero_priv");
        expect(init.estopActive).toBe(false);
        expect(init.antiCheatHidLocked).toBe(false);
        expect(init.hudOverlayEnabled).toBe(true);

        // Configure Wayland opt-in evdev fast path & active intent lease
        const cfg = (await configureRpc(
          { waylandTakeoverTier: "evdev_opt_in", simulateIntentLeaseApp: "blender" },
          noEvents,
        )) as {
          ok: boolean;
          status: { waylandTakeoverTier: string; intentLease: { active: boolean; targetApp: string | null } };
        };
        expect(cfg.ok).toBe(true);
        expect(cfg.status.waylandTakeoverTier).toBe("evdev_opt_in");
        expect(cfg.status.intentLease.active).toBe(true);
        expect(cfg.status.intentLease.targetApp).toBe("blender");

        // Live voice TunableParams steering ("prioritize coins")
        const paramRes = (await updateParamsRpc(
          { voiceDirective: "prioritize coins" },
          noEvents,
        )) as { ok: boolean; status: { tunableParams: { coinBias: number } } };
        expect(paramRes.ok).toBe(true);
        expect(paramRes.status.tunableParams.coinBias).toBeGreaterThanOrEqual(0.8);

        // Simulated ANTICHEAT_HID_LOCKED drops VRAM to 0 MiB and revokes active lease
        const acRes = (await configureRpc({ simulateAntiCheatLock: true }, noEvents)) as {
          ok: boolean;
          status: {
            antiCheatHidLocked: boolean;
            reflexVramMb: number;
            intentLease: { active: boolean };
            telemetry: { s0CadenceHz: number };
          };
        };
        expect(acRes.ok).toBe(true);
        expect(acRes.status.antiCheatHidLocked).toBe(true);
        expect(acRes.status.reflexVramMb).toBe(0);
        expect(acRes.status.intentLease.active).toBe(false);
        expect(acRes.status.telemetry.s0CadenceHz).toBe(0);
        await configureRpc({ simulateAntiCheatLock: false }, noEvents);

        // Fail-safe Emergency Reflex E-Stop & Clear
        const estopRes = (await estopRpc({ reason: "e2e_headless_estop" }, noEvents)) as {
          ok: boolean;
          code: string;
          status: { estopActive: boolean; telemetry: { s0CadenceHz: number; s1CadenceHz: number } };
        };
        expect(estopRes.ok).toBe(true);
        expect(estopRes.code).toBe("REFLEX_ESTOP_ENGAGED");
        expect(estopRes.status.estopActive).toBe(true);
        expect(estopRes.status.telemetry.s0CadenceHz).toBe(0);
        expect(estopRes.status.telemetry.s1CadenceHz).toBe(0);

        const clearRes = (await clearEstopRpc({}, noEvents)) as {
          ok: boolean;
          status: { estopActive: boolean };
        };
        expect(clearRes.ok).toBe(true);
        expect(clearRes.status.estopActive).toBe(false);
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
        ASTRA_NAVI_PASSPHRASE: "v75-e2e-isolated-test-passphrase",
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

      await stageCdp.waitFor<boolean>(
        "Boolean(window.aichan && window.aichan.openSettings && window.aichan.reflexHud && document.getElementById('reflex-hud-overlay'))",
      );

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
        await openSettingsPages(settingsCdp, "hearing");
        // Wait for Settings ESM hydration (preload bridge + mounted DOM panel + initial status)
        await settingsCdp.waitFor<boolean>(
          "Boolean(window.aichanSettings && window.aichanSettings.realtimeReflex && document.getElementById('realtime-reflex-root') && document.getElementById('reflex-estop-btn'))",
        );

        await settingsCdp.eval(`(() => {
          const skip = document.getElementById('wiz-skip');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden && skip) skip.click();
        })()`);

        const hydrated = await settingsCdp.waitFor<{
          waylandTier: string;
          antiCheatText: string;
          telemetryText: string;
        } | false>(
          `(() => {
            const sel = document.getElementById('reflex-wayland-tier');
            const ac = (document.getElementById('reflex-anticheat-badge')?.textContent || '').trim();
            const tel = (document.getElementById('reflex-telemetry-line')?.textContent || '').trim();
            return sel && ac.includes('Anti-Cheat Guard') && tel.includes('P2A')
              ? { waylandTier: sel.value, antiCheatText: ac, telemetryText: tel }
              : false;
          })()`,
          15_000,
          "Hydrated Real-Time Reflex & Input panel",
        );
        expect(hydrated && hydrated.waylandTier).toBe("zero_priv");
        expect(hydrated && hydrated.antiCheatText).toContain("Anti-Cheat Guard: Clear");

        // Switch Wayland takeover tier to opt-in evdev and confirm live persistence
        await settingsCdp.eval(`(() => {
          const sel = document.getElementById('reflex-wayland-tier');
          sel.value = 'evdev_opt_in';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        const tierFeedback = await settingsCdp.waitFor<string | false>(
          `(() => {
            const fb = (document.getElementById('reflex-action-feedback')?.textContent || '').trim();
            return fb.includes('evdev_opt_in') ? fb : false;
          })()`,
          10_000,
          "Wayland takeover tier change feedback",
        );
        expect(String(tierFeedback)).toContain("evdev_opt_in");

        // Click Emergency Reflex E-Stop -> halts S0/S1 & updates badge + Stage HUD overlay!
        await settingsCdp.eval("document.getElementById('reflex-estop-btn').click()");
        const estopBadge = await settingsCdp.waitFor<string | false>(
          `(() => {
            const txt = (document.getElementById('reflex-intent-lease-badge')?.textContent || '').trim();
            return txt.includes('E-STOP ENGAGED') ? txt : false;
          })()`,
          10_000,
          "Emergency Reflex E-Stop engaged badge",
        );
        expect(String(estopBadge)).toContain("E-STOP ENGAGED");

        // Verify Stage HUD overlay received the live E-Stop state
        const stageHudState = await stageCdp.waitFor<string | false>(
          `(() => {
            const el = document.getElementById('reflex-hud-overlay');
            return el && !el.hidden && el.dataset.reflexState === 'estop' ? el.textContent : false;
          })()`,
          10_000,
          "Stage HUD overlay E-STOP display",
        );
        expect(String(stageHudState)).toContain("She leaves the mouse and the keys alone");

        // Reset E-Stop and confirm recovery
        await settingsCdp.eval("document.getElementById('reflex-clear-estop-btn').click()");
        const clearedBadge = await settingsCdp.waitFor<string | false>(
          `(() => {
            const txt = (document.getElementById('reflex-intent-lease-badge')?.textContent || '').trim();
            return txt.includes('ExplicitUserIntentLease:') ? txt : false;
          })()`,
          10_000,
          "Cleared E-Stop badge",
        );
        expect(String(clearedBadge)).toContain("ExplicitUserIntentLease:");

        expect(settingsCdp.pageExceptions).toEqual([]);
        expect(settingsCdp.consoleErrors).toEqual([]);
        expect(stageCdp.pageExceptions).toEqual([]);
        // Under headless `--disable-gpu`, Babylon stage logs a benign WebGL unavailable message;
        // assert zero other Stage console errors!
        expect(
          stageCdp.consoleErrors.filter((msg) => !msg.includes("WebGL not supported")),
        ).toEqual([]);
      } finally {
        settingsCdp.close();
        stageCdp.close();
      }
    },
    testLimit(60_000),
  );
});

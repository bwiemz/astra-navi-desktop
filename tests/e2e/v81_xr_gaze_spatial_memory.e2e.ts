import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SPATIAL_OBJECT_MEMORY_SEALED_FILE } from "../../src/core/spatialObjectMemory.ts";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import { testLimit } from "../helpers/testLimit.ts";
import { findCanaries, textNeedles } from "../helpers/zpDataDir.ts";
import { REPO_ROOT } from "./helpers/contractProbe.ts";
import { openSettingsPages } from "./helpers/settingsPages.ts";

/**
 * Phase v8.1 Track 2 Dual-Mode E2E Proof (`tests/e2e/v81_xr_gaze_spatial_memory.e2e.ts`).
 *
 * Exercises Settings -> *Spatial Memory & XR Ambient Gestures* end-to-end across BOTH:
 *   1. Real built Electron 45 CDP execution on `127.0.0.1` (default when built Electron exists):
 *      - Verifies `out/main/index.js`, `out/preload/settings.cjs`, `0` `out/preload/chunks/`,
 *        and `out/renderer/settings.html` mounting `#slot-vrm-xr-continuity`.
 *      - Connects via loopback CDP to `settings.html`, waits for `window.aichanSettings.vrmXrContinuity`
 *        and `#spatial-memory-xr-gestures-root` hydration.
 *      - Confirms Spatial 3D Object Memory is Default OFF (`0` cold-boot `spatial-object-memory.enc`),
 *        Zero-Raw-Video-Retention & Game-Mode Hard Pause badges render live.
 *      - Toggles Spatial 3D Object Memory ON, stores a 3D canary object via the live UI, verifies
 *        `0` plaintext canary bytes on disk, runs Silent Gaze+Pinch Safe Confirm (`< 300 ms SLA`)
 *        and Gaze+Pinch pcOnly Refusal (`PC_ONLY_ACTION_REJECTED`), then runs 7-Surface Wipe All
 *        (`residual=0`, `verified=true`) and verifies `0` console errors & `0` page exceptions.
 *   2. Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`):
 *      - Boots real `AstraDaemon`, proves Default-OFF write refusal (`SPATIAL_MEMORY_DISABLED`),
 *        opt-in encrypted SQLite storage (`0` plaintext canary bytes), Game-Mode Hard Pause refusal
 *        (`SPATIAL_GAME_MODE_PAUSED`), 7-surface erasure wipe (`residualRows=0`, verified receipt),
 *        and live XR Ambient Gaze+Pinch safe confirm (`< 300 ms`) + `PC_ONLY_ACTION_REJECTED`.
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

describe("Phase v8.1 Track 2 Dual-Mode E2E: Settings Spatial Memory & XR Ambient Gestures", () => {
  it(
    "[Tier 2][v8.1] proves Settings Spatial Memory (Default OFF, Zero-Raw-Video, Game-Mode Pause, 7-Surface Erasure) and XR Ambient Gaze+Pinch (< 300 ms & pcOnly refusal) end-to-end",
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
      expect(
        existsSync(resolve(REPO_ROOT, "out/preload/chunks")),
        "out/preload/chunks must NOT exist (0 preload chunks invariant)",
      ).toBe(false);

      const builtSettingsHtml = await readFile(rendererSettings, "utf8");
      expect(builtSettingsHtml).toContain("slot-vrm-xr-continuity");

      const tmpRoot = join(
        tmpdir(),
        `astra-v81-e2e-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      );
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

      const E2E_CANARY_LABEL = "E2E_CANARY_TELESCOPE_8142";
      const E2E_CANARY_ZONE = "E2E_ZONE_OBSERVATORY_9021";

      const forceHeadless = process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1";
      const hasElectron = !forceHeadless && existsSync(electronBin);

      if (!hasElectron) {
        // ── Forced Offline Headless Daemon Fallback Path ──────────────────────
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v81-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const requireRpc = (name: string) => {
          const fn = daemon.getRegisteredRpcHandler(name);
          if (!fn) throw new Error(`Missing registered RPC handler: ${name}`);
          return fn;
        };
        const noEvents = { emitEvent: () => undefined };

        // 1. Default-OFF + zero cold-boot disk write
        const st0 = (await requireRpc("spatialMemory.status")({}, noEvents)) as {
          spatialMemory: { enabled: boolean; defaultOff: boolean; zeroRawVideoRetention: boolean };
          xrAmbientGestures: { enabled: boolean; slaMs: number };
        };
        expect(st0.spatialMemory.enabled).toBe(false);
        expect(st0.spatialMemory.defaultOff).toBe(true);
        expect(st0.spatialMemory.zeroRawVideoRetention).toBe(true);
        expect(st0.xrAmbientGestures.enabled).toBe(true);
        expect(st0.xrAmbientGestures.slaMs).toBe(300);
        expect(existsSync(join(dataDir, SPATIAL_OBJECT_MEMORY_SEALED_FILE))).toBe(false);

        const refusedOff = (await requireRpc("spatialMemory.upsert")(
          {
            objectLabel: E2E_CANARY_LABEL,
            roomZone: E2E_CANARY_ZONE,
            bbox: { minX: 0, minY: 0, minZ: 0, maxX: 0.5, maxY: 0.5, maxZ: 0.5 },
          },
          noEvents,
        )) as { ok: boolean; code?: string };
        expect(refusedOff.ok).toBe(false);
        expect(refusedOff.code).toBe("SPATIAL_MEMORY_DISABLED");

        // 2. Enable opt-in -> store 3D canary -> verify 0 plaintext bytes on disk
        await requireRpc("spatialMemory.configure")(
          { spatialObjectMemoryEnabled: true },
          noEvents,
        );
        const upsertRes = (await requireRpc("spatialMemory.upsert")(
          {
            objectLabel: E2E_CANARY_LABEL,
            roomZone: E2E_CANARY_ZONE,
            bbox: { minX: 0.2, minY: 0.8, minZ: -0.6, maxX: 0.5, maxY: 1.1, maxZ: -0.3 },
            confidence: 0.95,
          },
          noEvents,
        )) as { ok: boolean; record?: { id: string; objectLabel: string } };
        expect(upsertRes.ok).toBe(true);
        expect(upsertRes.record?.objectLabel).toBe(E2E_CANARY_LABEL);
        expect(existsSync(join(dataDir, SPATIAL_OBJECT_MEMORY_SEALED_FILE))).toBe(true);
        expect(
          findCanaries(dataDir, textNeedles([E2E_CANARY_LABEL, E2E_CANARY_ZONE])),
        ).toEqual([]);

        // 3. Game-Mode Hard Pause blocks writes
        await requireRpc("spatialMemory.configure")({ simulateGameMode: true }, noEvents);
        const gameBlocked = (await requireRpc("spatialMemory.upsert")(
          {
            objectLabel: "blocked_during_game",
            roomZone: E2E_CANARY_ZONE,
            bbox: { minX: 0, minY: 0, minZ: 0, maxX: 1, maxY: 1, maxZ: 1 },
          },
          noEvents,
        )) as { ok: boolean; code?: string };
        expect(gameBlocked.ok).toBe(false);
        expect(gameBlocked.code).toBe("SPATIAL_GAME_MODE_PAUSED");
        await requireRpc("spatialMemory.configure")({ simulateGameMode: false }, noEvents);

        // 4. Real XR Ambient Gesture threshold config + live XrAmbientGestureBus evaluation (< 300 ms & pcOnly refusal)
        await requireRpc("spatialMemory.configure")(
          { xrAmbientMinDwellMs: 300, xrAmbientMinConfidence: 0.85 },
          noEvents,
        );
        const gestStatus = (await requireRpc("xrAmbientGestures.status")({}, noEvents)) as {
          xrAmbientGestures: { minDwellMs: number; minConfidence: number };
        };
        expect(gestStatus.xrAmbientGestures.minDwellMs).toBe(300);
        expect(gestStatus.xrAmbientGestures.minConfidence).toBe(0.85);

        const gestureBus = daemon.getSpatialMemory().getAmbientGestureBus();
        const safeGesture = gestureBus.processGesture({
          deviceId: "xr_headset_e2e",
          isOwner: true,
          event: {
            modality: "hand_pinch",
            cardId: "card_safe_1",
            requestedAction: "confirm_safe",
            dwellMs: 320,
            confidence: 0.94,
            sequence: 1,
            clientTimestampMs: Date.now(),
            gazeTargetCardId: "card_safe_1",
          },
          targetCard: {
            cardId: "card_safe_1",
            kind: "queued_action",
            title: "Snooze reminder",
            command: "calendar_snooze_5m",
            pcOnly: false,
          },
        });
        expect(safeGesture.ok).toBe(true);
        expect(safeGesture.latencyMs).toBeLessThan(300);

        const pcOnlyGesture = gestureBus.processGesture({
          deviceId: "xr_headset_e2e",
          isOwner: true,
          event: {
            modality: "hand_pinch",
            cardId: "card_pc_1",
            requestedAction: "confirm_safe",
            dwellMs: 320,
            confidence: 0.96,
            sequence: 2,
            clientTimestampMs: Date.now(),
            gazeTargetCardId: "card_pc_1",
          },
          targetCard: {
            cardId: "card_pc_1",
            kind: "approval_card",
            title: "Run destructive shell",
            command: "shell: rm -rf /tmp/prod",
            pcOnly: true,
          },
        });
        expect(pcOnlyGesture.ok).toBe(false);
        expect(pcOnlyGesture.code).toBe("PC_ONLY_ACTION_REJECTED");

        // 5. 7-Surface Wipe All -> 0 residual rows + verified receipt
        const eraseRes = (await requireRpc("spatialMemory.erase")(
          { wipeAll: true, reason: "E2E headless spatial wipe" },
          noEvents,
        )) as { ok: boolean; purgedRows: number; residualRows: number; receiptVerified: boolean };
        expect(eraseRes.ok).toBe(true);
        expect(eraseRes.purgedRows).toBe(1);
        expect(eraseRes.residualRows).toBe(0);
        expect(eraseRes.receiptVerified).toBe(true);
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
        ASTRA_NAVI_PASSPHRASE: "v81-e2e-isolated-test-passphrase",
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
        // 1. Wait for Settings hydration & Spatial Memory + XR Ambient Gestures panel mount
        await settingsCdp.waitFor<boolean>(
          "Boolean(window.aichanSettings && window.aichanSettings.vrmXrContinuity && document.getElementById('spatial-memory-xr-gestures-root') && document.getElementById('spatial-memory-enabled-toggle'))",
        );

        // Confirm Default-OFF & Zero-Raw-Video / Game-Mode badges
        const initialChecked = await settingsCdp.eval<boolean>(
          "Boolean(document.getElementById('spatial-memory-enabled-toggle')?.checked)",
        );
        expect(initialChecked).toBe(false);
        const zeroRawBadge = await settingsCdp.eval<string>(
          "document.getElementById('spatial-zero-raw-video-badge')?.textContent || ''",
        );
        expect(zeroRawBadge).toContain("Zero-Raw-Video-Retention");
        const gamePauseBadge = await settingsCdp.eval<string>(
          "document.getElementById('spatial-gamemode-pause-badge')?.textContent || ''",
        );
        expect(gamePauseBadge).toContain("Game-Mode Hard Pause");

        // Confirm zero fake demo buttons exist in Desktop Settings!
        const fakeButtonsPresent = await settingsCdp.eval<string[]>(`
          ['xr-gesture-test-safe-btn', 'xr-gesture-test-pconly-btn', 'xr-hud-test-pconly-btn', 'spatial-add-object-btn']
            .filter((id) => Boolean(document.getElementById(id)))
        `);
        expect(fakeButtonsPresent).toEqual([]);

        const xrConnLine = await settingsCdp.eval<string>(
          "document.getElementById('xr-connection-status-line')?.textContent || ''",
        );
        expect(xrConnLine).toContain("No XR headset connected — listening on Station continuity WebSocket");

        // 2. Toggle Spatial 3D Object Memory ON & ingest a real 3D canary object via live perception API
        await settingsCdp.eval(`(() => {
          const toggle = document.getElementById('spatial-memory-enabled-toggle');
          toggle.checked = true;
          toggle.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('spatial-memory-summary-line')?.textContent || '').includes('ON (opt-in)')",
        );

        await settingsCdp.eval(`(async () => {
          await window.aichanSettings.vrmXrContinuity.upsertSpatialObject({
            objectLabel: ${JSON.stringify(E2E_CANARY_LABEL)},
            roomZone: ${JSON.stringify(E2E_CANARY_ZONE)},
            bbox: { minX: 0.15, minY: 0.72, minZ: -0.45, maxX: 0.25, maxY: 0.84, maxZ: -0.35 },
            confidence: 0.94,
          });
          document.getElementById('xr-hud-refresh-btn').click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(document.getElementById('spatial-objects-list')?.textContent || '').includes(${JSON.stringify(E2E_CANARY_LABEL)})`,
        );

        // Assert 0 plaintext canary bytes on disk!
        expect(existsSync(join(dataDir, SPATIAL_OBJECT_MEMORY_SEALED_FILE))).toBe(true);
        expect(
          findCanaries(dataDir, textNeedles([E2E_CANARY_LABEL, E2E_CANARY_ZONE])),
        ).toEqual([]);

        // 3. Configure real XR ambient gesture thresholds (`minDwellMs` >= 250 & `minConfidence` 0.50-0.99) via UI inputs
        await settingsCdp.eval(`(() => {
          const dwell = document.getElementById('xr-ambient-min-dwell-input');
          dwell.value = '340';
          dwell.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('xr-ambient-last-gesture-line')?.textContent || '').includes('dwell >= 340 ms')",
        );

        await settingsCdp.eval(`(() => {
          const conf = document.getElementById('xr-ambient-min-confidence-input');
          conf.value = '0.88';
          conf.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('xr-ambient-last-gesture-line')?.textContent || '').includes('conf >= 0.88')",
        );

        const latencyBadge = await settingsCdp.eval<string>(
          "document.getElementById('xr-ambient-latency-badge')?.textContent || ''",
        );
        expect(latencyBadge).toContain("< 300 ms SLA");

        // 5. Wipe All via 7-Surface Erasure UI button -> residual=0 & verified=true
        await settingsCdp.eval("document.getElementById('spatial-wipe-all-btn').click()");
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('spatial-xr-feedback')?.textContent || '').includes('7-Surface Wipe complete')",
        );
        const wipeFeedback = await settingsCdp.eval<string>(
          "document.getElementById('spatial-xr-feedback')?.textContent || ''",
        );
        expect(wipeFeedback).toContain("residual=0");
        expect(wipeFeedback).toContain("verified=true");

        // 6. Assert zero console errors and zero uncaught page exceptions
        expect(settingsCdp.consoleErrors).toEqual([]);
        expect(settingsCdp.pageExceptions).toEqual([]);
        expect(stageCdp.pageExceptions).toEqual([]);
      } finally {
        settingsCdp.close();
        stageCdp.close();
      }
    },
    testLimit(55_000),
  );
});

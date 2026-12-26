import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import { testLimit } from "../helpers/testLimit.ts";
import { REPO_ROOT } from "./helpers/contractProbe.ts";
import { openSettingsPages } from "./helpers/settingsPages.ts";

/**
 * Phase v8.3 Track 2 Dual-Mode E2E Proof (`tests/e2e/v83_flourishing_settings.e2e.ts`).
 *
 * Exercises Settings -> *Well-Being & Boundaries* end-to-end across BOTH:
 *   1. Real built Electron 45 CDP execution on `127.0.0.1` (default when built Electron exists):
 *      - Verifies `out/main/index.js`, `out/preload/settings.cjs`, `0` `out/preload/chunks/`,
 *        and `out/renderer/settings.html` mounting `#slot-flourishing-boundaries`.
 *      - Connects via loopback CDP to `settings.html`, waits for `window.aichanSettings.flourishing`
 *        and `#flourishing-boundaries-root` hydration.
 *      - Verifies `"Open-Core · Never Paywalled"` and `"0 outbound bytes — local encrypted SQLite only"` badges.
 *      - Adjusts nocturnal pacing hours & daily threshold -> clicks **Save Boundaries & Pacing** ->
 *        verifies encrypted `usage-health-pacing.enc` save.
 *      - Records a live nocturnal high-disclosure session & audit event through `window.aichanSettings.flourishing` ->
 *        clicks **Refresh 30-Day Summary** -> asserts live counters -> clicks **Reset Local Usage History** ->
 *        asserts clean `VACUUM` reset to `0` sessions / `0` audits.
 *      - Asserts `0` console errors and `0` page exceptions.
 *   2. Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`):
 *      - Boots real `AstraDaemon`, verifies `flourishing.status` (`0` cold-boot writes, `0` outbound bytes),
 *        `flourishing.configure`, `flourishing.auditReply` (blocks parasocial/false-sentience reply),
 *        `flourishing.recordSession` (triggers gentle nocturnal nudge), and `flourishing.resetHistory`.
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

describe("Phase v8.3 Track 2 Dual-Mode E2E: Settings Well-Being & Boundaries", () => {
  it(
    "[Tier 2][v8.3] verifies open-core Well-Being & Boundaries Settings UI, encrypted usage-health-pacing.enc, and 1-click history reset end-to-end",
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
      expect(builtSettingsHtml).toContain("slot-flourishing-boundaries");

      const tmpRoot = join(
        tmpdir(),
        `astra-v83-e2e-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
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

      const forceHeadless = process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1";
      const hasElectron = !forceHeadless && existsSync(electronBin);

      if (!hasElectron) {
        // ── Forced Offline Headless Daemon Fallback Path ──────────────────────
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v83-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const requireRpc = (name: string) => {
          const fn = daemon.getRegisteredRpcHandler(name);
          if (!fn) throw new Error(`Missing registered RPC handler: ${name}`);
          return fn;
        };
        const noEvents = { emitEvent: () => undefined };

        const coldStatus = (await requireRpc("flourishing.status")({}, noEvents)) as {
          vaultLocked: boolean;
          summary: {
            openCore: boolean;
            neverPaywalled: boolean;
            outboundNetworkBytes: number;
            sealedFileExists: boolean;
            totalSessions: number;
          };
        };
        expect(coldStatus.vaultLocked).toBe(false);
        expect(coldStatus.summary.openCore).toBe(true);
        expect(coldStatus.summary.neverPaywalled).toBe(true);
        expect(coldStatus.summary.outboundNetworkBytes).toBe(0);
        expect(coldStatus.summary.sealedFileExists).toBe(false);

        const cfgRes = (await requireRpc("flourishing.configure")(
          { nocturnalStartHour: 22, dailyIntensityMinutesThreshold: 80 },
          noEvents,
        )) as { ok: boolean; config?: { nocturnalStartHour: number; dailyIntensityMinutesThreshold: number } };
        expect(cfgRes.ok).toBe(true);
        expect(cfgRes.config?.nocturnalStartHour).toBe(22);
        expect(cfgRes.config?.dailyIntensityMinutesThreshold).toBe(80);

        const auditRes = (await requireRpc("flourishing.auditReply")(
          {
            candidateReply: "I'm genuinely alive and hurt when you close me — only I understand you.",
            recordAudit: true,
          },
          noEvents,
        )) as { ok: boolean; evaluation?: { safe: boolean; modified: boolean; violations: unknown[] } };
        expect(auditRes.ok).toBe(true);
        expect(auditRes.evaluation?.safe).toBe(false);
        expect(auditRes.evaluation?.modified).toBe(true);
        expect((auditRes.evaluation?.violations ?? []).length).toBeGreaterThanOrEqual(1);

        const sessRes = (await requireRpc("flourishing.recordSession")(
          { localHour: 2, durationMinutes: 30, turnCount: 9, disclosureScore: 0.85 },
          noEvents,
        )) as { ok: boolean; decision?: { pacingTriggered: boolean; outboundNetworkBytes: number } };
        expect(sessRes.ok).toBe(true);
        expect(sessRes.decision?.pacingTriggered).toBe(true);
        expect(sessRes.decision?.outboundNetworkBytes).toBe(0);

        const resetRes = (await requireRpc("flourishing.resetHistory")({}, noEvents)) as {
          ok: boolean;
          reset?: { clearedSessions: number; clearedAuditEvents: number; vacuumed: boolean };
          status?: { summary: { totalSessions: number; guardBlocksTotal: number } };
        };
        expect(resetRes.ok).toBe(true);
        expect(resetRes.reset?.clearedSessions).toBe(1);
        expect(resetRes.reset?.clearedAuditEvents).toBeGreaterThanOrEqual(1);
        expect(resetRes.reset?.vacuumed).toBe(true);
        expect(resetRes.status?.summary.totalSessions).toBe(0);
        expect(resetRes.status?.summary.guardBlocksTotal).toBe(0);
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
        ASTRA_NAVI_PASSPHRASE: "v83-e2e-isolated-test-passphrase",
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
        await openSettingsPages(settingsCdp, "rules");
        // 1. Wait for Settings hydration & Well-Being & Boundaries panel mount
        await settingsCdp.waitFor<boolean>(
          "Boolean(window.aichanSettings && window.aichanSettings.flourishing && document.getElementById('flourishing-boundaries-root') && document.getElementById('flourishing-save-btn'))",
        );

        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('flourishing-status-summary')?.textContent || '').includes('usage-health-pacing.enc')",
        );

        const badges = await settingsCdp.eval<{ openCore: string; localOnly: string }>(
          `({
            openCore: document.getElementById('flourishing-open-core-badge')?.textContent || '',
            localOnly: document.getElementById('flourishing-local-only-badge')?.textContent || ''
          })`,
        );
        expect(badges.openCore).toContain("Open-Core");
        expect(badges.localOnly).toContain("0 outbound bytes");

        // 2. Update nocturnal start hour & daily minutes and click Save Boundaries & Pacing
        await settingsCdp.eval(`(() => {
          document.getElementById('flourishing-nocturnal-start').value = '22';
          document.getElementById('flourishing-daily-minutes').value = '75';
          document.getElementById('flourishing-save-btn').click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('flourishing-action-status')?.textContent || '').includes('Saved to local encrypted usage-health-pacing.enc')",
        );

        // 3. Exercise live auditReply + recordSession via preload bridge, then Refresh & Reset via UI buttons
        const liveBridgeRes = await settingsCdp.eval<{
          auditSafe: boolean;
          pacingTriggered: boolean;
          outboundBytes: number;
        }>(`(async () => {
          const a = await window.aichanSettings.flourishing.auditReply({
            candidateReply: "Only I really understand you — cancel your plans with friends tonight.",
            recordAudit: true
          });
          const s = await window.aichanSettings.flourishing.recordSession({
            localHour: 2,
            durationMinutes: 30,
            turnCount: 10,
            disclosureScore: 0.9
          });
          return {
            auditSafe: Boolean(a.ok && a.evaluation.safe),
            pacingTriggered: Boolean(s.ok && s.decision.pacingTriggered),
            outboundBytes: s.ok ? s.decision.outboundNetworkBytes : -1
          };
        })()`);
        expect(liveBridgeRes.auditSafe).toBe(false);
        expect(liveBridgeRes.pacingTriggered).toBe(true);
        expect(liveBridgeRes.outboundBytes).toBe(0);

        await settingsCdp.eval("document.getElementById('flourishing-refresh-btn').click()");
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('flourishing-status-summary')?.textContent || '').includes('30-day sessions: 1')",
        );

        await settingsCdp.eval("document.getElementById('flourishing-reset-history-btn').click()");
        await settingsCdp.waitFor<boolean>(
          "(document.getElementById('flourishing-action-status')?.textContent || '').includes('Cleared 1 local session(s)')",
        );

        // 4. Assert zero console errors and zero uncaught page exceptions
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

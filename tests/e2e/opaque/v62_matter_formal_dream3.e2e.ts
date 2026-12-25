import { spawn, type ChildProcess } from "node:child_process";
import { createSocket as createDgramSocket, type Socket as DgramSocket } from "node:dgram";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  startLocalMatter14DeviceServer,
  type LocalMatter14DeviceServer,
} from "../../../src/core/matter14Local.ts";
import { DaemonIpcClient } from "../../../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { openSettingsPages } from "../helpers/settingsPages.ts";

/**
 * Phase v6.2 Track 2 Dual-Mode Live Electron E2E Proof
 * (`tests/e2e/opaque/v62_matter_formal_dream3.e2e.ts`).
 *
 * Exercises ALL 3 Phase v6.2 Track 2 Settings surfaces end-to-end:
 *   1. Settings *Smart Home (Matter 1.4 Controller)* — live pure-Node `@matter/main` PASE/CASE
 *      commissioning of a real virtual Matter 1.4 OnOff light node over loopback UDP, Toggle On/Off,
 *      Read State, audit log verification, off-by-default `experimentalMatterCameras` toggle, and remove.
 *   2. Settings *Plugins -> Formal Verification Badges* — live SHA-256 verification of committed
 *      Quint (10,000 traces, 0 violations) + Verus (12/12 verified pure-Rust cores) + Z3 + Ed25519
 *      badges for `homelab-ops`, `creative-pipeline`, and `lan-game-copilot`.
 *   3. Settings *Dreaming 3.0 & Isolated Compartments* — off-by-default opt-in toggle, hard
 *      personal-fact/PII rejection, skill/style record admission, isolated Retrain, and Wipe +
 *      verified 7-surface SHA-256 cryptographic erasure receipt!
 *
 * Supports BOTH:
 *   - Live built Electron CDP execution on `127.0.0.1` (default when Electron binary is installed)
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
let activeTmpRoot: string | null = null;
let activeMatterServer: LocalMatter14DeviceServer | null = null;
let activeMdnsRelay: DgramSocket | null = null;

async function startLoopbackMdnsRelay(): Promise<{ port: number; close(): Promise<void> }> {
  const sock = createDgramSocket("udp4");
  const peers = new Set<number>();
  sock.on("message", (msg, rinfo) => {
    peers.add(rinfo.port);
    if (msg.toString("utf8") === "ASTRA_MDNS_REG") return;
    for (const p of peers) {
      if (p === rinfo.port) continue;
      sock.send(msg, p, "127.0.0.1");
    }
  });
  await new Promise<void>((res, rej) => {
    sock.once("error", rej);
    sock.bind(0, "127.0.0.1", () => res());
  });
  const addr = sock.address();
  activeMdnsRelay = sock;
  return {
    port: addr.port,
    close: () =>
      new Promise<void>((done) => {
        try {
          sock.close(() => done());
        } catch {
          done();
        }
      }),
  };
}

afterEach(async () => {
  delete process.env["ASTRA_MATTER_LOOPBACK_MDNS_PORT"];
  if (activeMatterServer) {
    await activeMatterServer.stop().catch(() => undefined);
    activeMatterServer = null;
  }
  if (activeMdnsRelay) {
    const r = activeMdnsRelay;
    activeMdnsRelay = null;
    await new Promise<void>((done) => {
      try {
        r.close(() => done());
      } catch {
        done();
      }
    });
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

describe("Phase v6.2 Track 2 Dual-Mode E2E: Smart Home (Matter 1.4), Formal Verification Badges & Dreaming 3.0", () => {
  it(
    "[Tier 2][v6.2] verifies live Matter 1.4 commissioning/toggle, Plugins formal verification badges, and Dreaming 3.0 compartments + 7-surface wipe receipt",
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
      expect(preloadSettingsSrc).toContain("settings:matter-status");
      expect(preloadSettingsSrc).toContain("settings:matter-commission");
      expect(preloadSettingsSrc).toContain("settings:dreaming3-status");
      expect(preloadSettingsSrc).toContain("settings:dreaming3-wipe");
      expect(preloadSettingsSrc).toContain("settings:plugins-formal-status");
      expect(rendererSettingsHtml).toContain("slot-smart-home-matter");
      expect(rendererSettingsHtml).toContain("slot-plugins-formal-badges");
      expect(rendererSettingsHtml).toContain("slot-dreaming3-compartments");

      const tmpRoot = join(tmpdir(), `astra-v62-e2e-${Date.now()}-${process.pid}`);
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

      // Start a strictly-loopback 127.0.0.1 UDP mDNS relay so cross-process Matter PASE/CASE
      // discovery between Vitest's virtual device and Electron's AstraDaemon stays 100% on 127.0.0.1.
      const isHeadlessMode =
        process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin);
      const mdnsRelay = isHeadlessMode ? null : await startLoopbackMdnsRelay();
      if (mdnsRelay) {
        process.env["ASTRA_MATTER_LOOPBACK_MDNS_PORT"] = String(mdnsRelay.port);
      }

      // Start a real in-process @matter/main virtual Matter 1.4 OnOff Light node over loopback UDP.
      const virtualLight = await startLocalMatter14DeviceServer({
        "desk-lamp": { onOff: false },
      });
      activeMatterServer = virtualLight;

      // Forced offline headless CI mode (also runs when Electron binary is not installed).
      if (isHeadlessMode) {
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          socketPath: daemonSocket,
          startIpcServer: true,
          encryptionPassphrase: "v62-e2e-headless-passphrase",
          skipBackgroundTimers: true,
        });
        await daemon.start();
        const client = new DaemonIpcClient({
          socketPath: daemonSocket,
          dataDir,
          timeoutMs: 25_000,
        });
        await client.connect();
        try {
          // 1. Live @matter/main PASE/CASE commissioning + OnOff toggle + read + camera toggle + remove
          const mStatus0 = await client.call<{
            experimentalMatterCameras: boolean;
            pairedDeviceCount: number;
          }>("matter14.status");
          expect(mStatus0.experimentalMatterCameras).toBe(false);
          expect(mStatus0.pairedDeviceCount).toBe(0);

          const commissioned = await client.call<{ nodeId: string; name: string }>(
            "matter14.commissionWithCode",
            {
              pairingCode: virtualLight.manualPairingCode,
              name: "E2E Desk Lamp",
              host: virtualLight.host,
              port: virtualLight.port,
            },
          );
          expect(commissioned.name).toBe("E2E Desk Lamp");

          const toggled = await client.call<{ ok: boolean; attributes: { onOff?: boolean } }>(
            "matter14.invokeCommand",
            {
              nodeId: commissioned.nodeId,
              cluster: "OnOff",
              command: "toggle",
              captainConfirmed: true,
            },
          );
          expect(toggled.ok).toBe(true);
          expect(virtualLight.getNodeState("desk-lamp")?.onOff).toBe(true);

          const readRes = await client.call<{ attributes: { onOff?: boolean } }>(
            "matter14.readCluster",
            { nodeId: commissioned.nodeId, cluster: "OnOff" },
          );
          expect(readRes.attributes.onOff).toBe(true);

          const camOn = await client.call<{ experimentalMatterCameras: boolean }>(
            "matter14.setExperimentalCameras",
            { enabled: true, captainOptIn: true },
          );
          expect(camOn.experimentalMatterCameras).toBe(true);
          const camOff = await client.call<{ experimentalMatterCameras: boolean }>(
            "matter14.setExperimentalCameras",
            { enabled: false },
          );
          expect(camOff.experimentalMatterCameras).toBe(false);

          const removed = await client.call<{ removed: boolean }>("matter14.removeDevice", {
            nodeId: commissioned.nodeId,
          });
          expect(removed.removed).toBe(true);

          // 2. Formal Verification Badges (Quint + Verus + Z3 + Ed25519)
          const formal = await client.call<{
            ok: boolean;
            quintSpecsVerified: number;
            quintSimulationTraces: number;
            verusTotalVerifiedItems: number;
            plugins: Array<{ pluginId: string; verified: boolean; ed25519SignedBundledPlugin: boolean }>;
          }>("pcc.formalStatus");
          expect(formal.ok).toBe(true);
          expect(formal.quintSpecsVerified).toBe(4);
          expect(formal.quintSimulationTraces).toBeGreaterThanOrEqual(10_000);
          expect(formal.verusTotalVerifiedItems).toBeGreaterThanOrEqual(12);
          expect(formal.plugins.map((p) => p.pluginId).sort()).toEqual([
            "creative-pipeline",
            "homelab-ops",
            "lan-game-copilot",
          ]);
          expect(formal.plugins.every((p) => p.verified && p.ed25519SignedBundledPlugin)).toBe(true);

          // 3. Dreaming 3.0 opt-in, personal-fact rejection, skill/style admission, retrain & 7-surface wipe
          const d0 = await client.call<{ enabled: boolean; enabledByDefault: boolean }>(
            "dreaming3.status",
          );
          expect(d0.enabledByDefault).toBe(false);
          expect(d0.enabled).toBe(false);

          const dOn = await client.call<{ enabled: boolean }>("dreaming3.setEnabled", {
            enabled: true,
            captainOptIn: true,
          });
          expect(dOn.enabled).toBe(true);

          const rejectedPii = await client.call<{ admitted: boolean; code?: string }>(
            "dreaming3.admitRecord",
            {
              candidate: {
                compartmentId: "style-e2e-alpha",
                domain: "style",
                title: "Blocked personal email",
                prompt: "My contact info",
                response: "Email me at owner@example.com or 555-123-4567.",
              },
            },
          );
          expect(rejectedPii.admitted).toBe(false);

          const admittedStyle = await client.call<{ admitted: boolean }>("dreaming3.admitRecord", {
            candidate: {
              compartmentId: "style-e2e-alpha",
              domain: "style",
              title: "Concise status style",
              prompt: "Summarize build health",
              response: "[STATUS] Green · 0 failures · Next: ship PR",
            },
          });
          expect(admittedStyle.admitted).toBe(true);

          const retrained = await client.call<{ manifest: { epoch: number } }>(
            "dreaming3.retrainCompartment",
            { compartmentId: "style-e2e-alpha" },
          );
          expect(retrained.manifest.epoch).toBe(1);

          const wiped = await client.call<{
            wiped: boolean;
            filesRemoved: number;
            erasureReceiptId: string | null;
            erasureReceiptHash: string | null;
          }>("dreaming3.wipeCompartment", {
            compartmentId: "style-e2e-alpha",
            withErasureCascade: true,
            reason: "v6.2 E2E headless wipe verification",
          });
          expect(wiped.wiped).toBe(true);
          expect(wiped.filesRemoved).toBeGreaterThanOrEqual(1);
          expect(wiped.erasureReceiptId).toBeTruthy();
          expect(wiped.erasureReceiptHash).toMatch(/^[0-9a-f]{64}$/);
        } finally {
          client.close();
          await daemon.stop().catch(() => undefined);
        }
        return;
      }

      // Live built Electron CDP mode on 127.0.0.1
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
        ASTRA_NAVI_PASSPHRASE: "v62-e2e-electron-passphrase",
        ASTRA_NAVI_DISABLE_VOICE_BOOTSTRAP: "1",
        ...(mdnsRelay ? { ASTRA_MATTER_LOOPBACK_MDNS_PORT: String(mdnsRelay.port) } : {}),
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
        await openSettingsPages(settingsCdp, "tools", "stores", "home");
        await settingsCdp.waitFor<boolean>(
          `Boolean(
            window.aichanSettings &&
            window.aichanSettings.smartHomeMatter &&
            window.aichanSettings.dreaming3 &&
            window.aichanSettings.pluginsFormalVerification &&
            document.getElementById('smart-home-matter-root') &&
            document.getElementById('plugins-formal-badges-root') &&
            document.getElementById('dreaming3-compartments-root')
          )`,
        );

        // Dismiss onboarding wizard if visible so Settings sections are cleanly interactive
        await settingsCdp.eval(`(() => {
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden) {
            const skip = document.getElementById('wiz-skip') || document.getElementById('wiz-close');
            if (skip) skip.click();
          }
        })()`);

        // 1. Verify Plugins -> Formal Verification Badges rendered live SHA-256 attestations
        const formalUi = await settingsCdp.waitFor<
          { summary: string; badgeCount: number; homelabBadge: string } | false
        >(
          `(() => {
            const summary = (document.getElementById('plugins-formal-summary-badge')?.textContent || '').trim();
            const cards = document.querySelectorAll('#plugins-formal-list [data-formal-plugin-id]');
            const homelab = (document.getElementById('formal-badge-homelab-ops')?.textContent || '').trim();
            if (!summary.includes('Verified:') || cards.length !== 3 || !homelab.includes('Verus')) return false;
            return { summary, badgeCount: cards.length, homelabBadge: homelab };
          })()`,
          15_000,
          "Plugins formal verification badges",
        );
        expect(formalUi).toBeTruthy();
        if (formalUi) {
          expect(formalUi.badgeCount).toBe(3);
          expect(formalUi.summary).toContain("10,000 traces");
          expect(formalUi.homelabBadge).toContain("Ed25519 Signed");
        }

        // 2. Smart Home (Matter 1.4) panel: off-by-default cameras + live cross-process UDP PASE/CASE commissioning
        const matterCamDefault = await settingsCdp.eval<boolean>(
          "document.getElementById('matter-experimental-cameras').checked",
        );
        expect(matterCamDefault).toBe(false);

        await settingsCdp.eval(`
          document.getElementById('matter-pairing-code').value = ${JSON.stringify(virtualLight.manualPairingCode)};
          document.getElementById('matter-device-name').value = 'E2E Desk Lamp';
          document.getElementById('matter-device-host').value = ${JSON.stringify(virtualLight.host)};
          document.getElementById('matter-device-port').value = ${JSON.stringify(String(virtualLight.port))};
          document.getElementById('matter-commission-btn').click();
        `);

        const matterCommissionedText = await settingsCdp.waitFor<string | false>(
          `(() => {
            const fb = (document.getElementById('matter-commission-feedback')?.textContent || '').trim();
            if (fb && !fb.includes('Commissioning over PASE/CASE') && !fb.includes('Commissioned ')) {
              throw new Error('Commission UI error: ' + fb);
            }
            const cards = document.querySelectorAll('#matter-devices-list [data-matter-node-id]');
            if (cards.length < 1) return false;
            return (cards[0].textContent || '').trim();
          })()`,
          20_000,
          "Commissioned Matter 1.4 device card",
        );
        expect(matterCommissionedText).toContain("E2E Desk Lamp");

        // Click Toggle On/Off on the real paired device
        await settingsCdp.eval(`(() => {
          const btn = Array.from(document.querySelectorAll('#matter-devices-list button'))
            .find((b) => (b.textContent || '').trim() === 'Toggle On/Off');
          if (!btn) throw new Error('Toggle button not found');
          btn.click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(document.getElementById('matter-status-line')?.textContent || '').includes('Toggled E2E Desk Lamp')`,
          15_000,
          "Matter toggle confirmation",
        );
        expect(virtualLight.getNodeState("desk-lamp")?.onOff).toBe(true);

        // Verify audit log rendered
        const auditText = await settingsCdp.eval<string>(
          "(document.getElementById('matter-audit-log-list')?.textContent || '').trim()",
        );
        expect(auditText).toContain("invoke");

        // Toggle experimental Matter 1.5.1 cameras ON then back OFF
        await settingsCdp.eval(`(() => {
          const cb = document.getElementById('matter-experimental-cameras');
          cb.checked = true;
          cb.dispatchEvent(new Event('change'));
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(document.getElementById('matter-cameras-status')?.textContent || '').includes('RAM-only')`,
          10_000,
          "Experimental cameras enabled status",
        );
        await settingsCdp.eval(`(() => {
          const cb = document.getElementById('matter-experimental-cameras');
          cb.checked = false;
          cb.dispatchEvent(new Event('change'));
        })()`);

        // 3. Dreaming 3.0 & Compartments: off by default, opt-in, PII rejection, style admit, Retrain, Wipe + 7-surface receipt
        const d3Default = await settingsCdp.eval<boolean>(
          "document.getElementById('dreaming3-enabled-toggle').checked",
        );
        expect(d3Default).toBe(false);

        await settingsCdp.eval(`(() => {
          const cb = document.getElementById('dreaming3-enabled-toggle');
          cb.checked = true;
          cb.dispatchEvent(new Event('change'));
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(document.getElementById('dreaming3-status-line')?.textContent || '').includes('Enabled (opt-in)')`,
          10_000,
          "Dreaming 3.0 opt-in enabled",
        );

        // Personal fact must be blocked inline
        await settingsCdp.eval(`
          document.getElementById('dreaming3-comp-id').value = 'style-e2e-alpha';
          document.getElementById('dreaming3-domain').value = 'style';
          document.getElementById('dreaming3-record-title').value = 'Personal PII test';
          document.getElementById('dreaming3-record-prompt').value = 'Remember my email';
          document.getElementById('dreaming3-record-response').value = 'Contact alice@example.com SSN 123-45-6789';
          document.getElementById('dreaming3-admit-btn').click();
        `);
        const piiRejectMsg = await settingsCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('dreaming3-admit-feedback')?.textContent || '').trim();
            return t.includes('Rejected') ? t : false;
          })()`,
          10_000,
          "Dreaming 3.0 PII rejection feedback",
        );
        expect(piiRejectMsg).toContain("DREAMING3_PERSONAL_FACT_REJECTED");

        // Clean style record admitted, retrained, then wiped with 7-surface receipt
        await settingsCdp.eval(`
          document.getElementById('dreaming3-comp-id').value = 'style-e2e-alpha';
          document.getElementById('dreaming3-domain').value = 'style';
          document.getElementById('dreaming3-record-title').value = 'Concise executive format';
          document.getElementById('dreaming3-record-prompt').value = 'Summarize test run';
          document.getElementById('dreaming3-record-response').value = '[EXEC] Green · 0 errors · Ready';
          document.getElementById('dreaming3-admit-btn').click();
        `);
        await settingsCdp.waitFor<boolean>(
          `document.querySelectorAll('#dreaming3-compartments-list [data-compartment-id="style-e2e-alpha"]').length === 1`,
          10_000,
          "Dreaming 3.0 compartment card rendered",
        );

        await settingsCdp.eval(`(() => {
          const btn = document.querySelector('#dreaming3-compartments-list [data-compartment-id="style-e2e-alpha"] button[data-action="retrain"]');
          if (!btn) throw new Error('Retrain button missing');
          btn.click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(document.getElementById('dreaming3-compartments-list')?.textContent || '').includes('Epoch 1')`,
          10_000,
          "Dreaming 3.0 retrained epoch 1",
        );

        await settingsCdp.eval(`(() => {
          const btn = document.querySelector('#dreaming3-compartments-list [data-compartment-id="style-e2e-alpha"] button[data-action="wipe"]');
          if (!btn) throw new Error('Wipe button missing');
          btn.click();
        })()`);
        const wipeReceiptMsg = await settingsCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('dreaming3-wipe-receipt-status')?.textContent || '').trim();
            return t.includes('Wiped style-e2e-alpha') && t.includes('7-surface receipt') ? t : false;
          })()`,
          15_000,
          "Dreaming 3.0 wipe + 7-surface receipt confirmation",
        );
        expect(wipeReceiptMsg).toContain("7-surface receipt");

        expect(settingsCdp.pageExceptions).toEqual([]);
        expect(stageCdp.pageExceptions).toEqual([]);
      } finally {
        settingsCdp.close();
        stageCdp.close();
      }
    },
    testLimit(120_000),
  );
});

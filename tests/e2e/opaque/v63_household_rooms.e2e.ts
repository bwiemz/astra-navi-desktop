import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WyomingTcpClient } from "../../../plugins/home-assistant-mqtt/index.ts";
import { WyomingMultiRoomBridgeServer } from "../../../src/core/wyomingMultiRoom.ts";
import { DaemonIpcClient } from "../../../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type {
  HouseholdRoomsActionResult,
  HouseholdRoomsStatusView,
} from "../../../src/shared/v63HouseholdRoomsIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v6.3 Track 1 Dual-Mode Live Electron E2E Proof
 * (`tests/e2e/opaque/v63_household_rooms.e2e.ts`).
 *
 * Exercises Settings *Household & Rooms* end-to-end across BOTH:
 *   - Live built Electron 45 CDP execution on `127.0.0.1`
 *   - Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`)
 *
 * Verifies:
 *   1. Built artifacts (`out/main/index.js`, `out/preload/settings.cjs` with `0` preload chunks,
 *      `out/renderer/settings.html` mounting `#slot-household-rooms`).
 *   2. Member enrollment (`alice`), live CPU CAM++/Fbank speaker confidence test (`voice_hint_only`),
 *      Wyoming room privacy rule (`living_room` / `voice-pe-living`), partition inspection,
 *      1-click HKDF member partition wipe with SHA-256 receipt, Instant Guest Mode fail-closed
 *      override, and opt-in `CC-BY-4.0` `pyannote` diarization consent gating!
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
let activeDaemon: AstraDaemon | null = null;
let activeWyoming: WyomingMultiRoomBridgeServer | null = null;

afterEach(async () => {
  if (activeWyoming) {
    await activeWyoming.stop().catch(() => undefined);
    activeWyoming = null;
  }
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

describe("Phase v6.3 Track 1 Dual-Mode E2E: Settings Household & Rooms, CAM++ Speaker Test, Partition Wipe, Guest Mode & CC-BY-4.0 Diarization", () => {
  it(
    "[Tier 2][v6.3] verifies Household & Rooms UI, member enrollment, speaker confidence test, HKDF wipe receipt, Guest Mode, and CC-BY-4.0 diarization consent end-to-end",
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
      expect(preloadSettingsSrc).toContain("settings:household-status");
      expect(preloadSettingsSrc).toContain("settings:household-enroll-member");
      expect(preloadSettingsSrc).toContain("settings:household-test-speaker");
      expect(preloadSettingsSrc).toContain("settings:household-wipe-partition");
      expect(preloadSettingsSrc).toContain("settings:household-set-guest-mode");
      expect(preloadSettingsSrc).toContain("settings:household-set-diarization-consent");
      expect(rendererSettingsHtml).toContain("slot-household-rooms");

      const tmpRoot = join(tmpdir(), `astra-v63-e2e-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const daemonSocket = join(tmpRoot, "daemon.sock");
      const tokenFile = join(tmpRoot, "daemon.token");

      await Promise.all([
        mkdir(fakeHome, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(xdgCache, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
      ]);

      // ── Forced Offline Headless Daemon Fallback (CI / Headless Mode) ────────
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          startIpcServer: true,
          socketPath: daemonSocket,
          tokenFile,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v63-headless-e2e-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const client = new DaemonIpcClient({
          socketPath: daemonSocket,
          tokenFile,
          dataDir,
          timeoutMs: 25_000,
        });
        await client.connect();
        try {
          const initStatus = await client.call<HouseholdRoomsStatusView>("household.status");
          expect(initStatus.camppProvider).toBe("cpu");
          expect(initStatus.diarization.enabled).toBe(false);
          expect(initStatus.guestMode).toBe(false);

          const en = await client.call<HouseholdRoomsActionResult>("household.setEnabled", {
            enabled: true,
          });
          expect(en.ok).toBe(true);

          const enrolled = await client.call<HouseholdRoomsActionResult>("household.enrollMember", {
            userId: "alice",
            displayName: "Alice",
            role: "member",
          });
          expect(enrolled.ok).toBe(true);
          expect(enrolled.status.members.some((m) => m.userId === "alice")).toBe(true);

          const tested = await client.call<HouseholdRoomsActionResult>("household.testSpeaker", {
            roomId: "living_room",
            probeTarget: "alice",
          });
          expect(tested.ok).toBe(true);
          expect(tested.attribution?.probableSpeaker).toBe("alice");
          expect(tested.attribution?.authTier).toBe("voice_hint_only");

          const roomRes = await client.call<HouseholdRoomsActionResult>("household.upsertRoom", {
            roomId: "living_room",
            label: "Living Room",
            satelliteId: "voice-pe-living",
            guestModeOnly: false,
            allowMemberMemories: true,
          });
          expect(roomRes.ok).toBe(true);

          const inspected = await client.call<HouseholdRoomsActionResult>(
            "household.inspectPartition",
            { partition: "member:alice" },
          );
          expect(inspected.ok).toBe(true);
          expect(inspected.inspection?.epoch).toBe(1);

          const wiped = await client.call<HouseholdRoomsActionResult>("household.wipePartition", {
            userId: "alice",
            reason: "Headless E2E wipe check",
          });
          expect(wiped.ok).toBe(true);
          expect(wiped.wipeReceipt?.hkdfKeyShredded).toBe(true);
          expect(wiped.wipeReceipt?.newEpoch).toBe(2);

          // Instant Guest Mode forces speaker attribution fail-closed to guest.
          const guestOn = await client.call<HouseholdRoomsActionResult>("household.setGuestMode", {
            enabled: true,
          });
          expect(guestOn.ok).toBe(true);
          const guestProbe = await client.call<HouseholdRoomsActionResult>("household.testSpeaker", {
            roomId: "living_room",
            probeTarget: "alice",
          });
          expect(guestProbe.attribution?.probableSpeaker).toBeNull();
          expect(guestProbe.attribution?.guestFallback).toBe(true);

          // CC-BY-4.0 opt-in diarization consent gate.
          const blockedEnable = await client.call<HouseholdRoomsActionResult>(
            "household.setDiarizationEnabled",
            { enabled: true },
          );
          expect(blockedEnable.ok).toBe(false);
          const consentOn = await client.call<HouseholdRoomsActionResult>(
            "household.setDiarizationConsent",
            { accepted: true },
          );
          expect(consentOn.ok).toBe(true);
          const allowedEnable = await client.call<HouseholdRoomsActionResult>(
            "household.setDiarizationEnabled",
            { enabled: true },
          );
          expect(allowedEnable.ok).toBe(true);
          expect(allowedEnable.status.diarization.enabled).toBe(true);

          // Live loopback TCP Wyoming satellite roundtrip in headless mode too!
          const wyoming = new WyomingMultiRoomBridgeServer({
            host: "127.0.0.1",
            port: 0,
            authToken: "v63-e2e-headless-wyoming-tok",
            onTranscribe: async () => ({ text: "what is the weather" }),
          });
          activeWyoming = wyoming;
          const { port } = await wyoming.start();
          const sat = new WyomingTcpClient("127.0.0.1", port, {
            authToken: "v63-e2e-headless-wyoming-tok",
          });
          await sat.connect();
          sat.send({
            type: "satellite-register",
            data: { satelliteId: "sat-e2e", roomId: "living_room", hardwareMuteState: "unmuted" },
          });
          expect((await sat.nextEvent()).type).toBe("satellite-registered");
          await sat.close();
        } finally {
          client.close();
        }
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
      const stageWsUrl = stageTarget.webSocketDebuggerUrl;
      if (!stageWsUrl) throw new Error("Stage target missing webSocketDebuggerUrl");
      const stageCdp = await LoopbackCdpClient.connect(stageWsUrl);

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
      const settingsWsUrl = settingsTarget.webSocketDebuggerUrl;
      if (!settingsWsUrl) throw new Error("Settings target missing webSocketDebuggerUrl");
      const settingsCdp = await LoopbackCdpClient.connect(settingsWsUrl);

      try {
        await settingsCdp.waitFor<boolean>(
          "Boolean(window.aichanSettings && window.aichanSettings.householdRooms && document.getElementById('household-rooms-root'))",
        );

        // Dismiss onboarding wizard if open and switch to Devices & Sync tab
        await settingsCdp.eval(`(() => {
          const skip = document.getElementById('wiz-skip');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden && skip) skip.click();
          const devTab = document.getElementById('cc-tab-devices');
          if (devTab) devTab.click();
        })()`);

        // 1. Verify initial AAL0 badge & notice
        const badgeText = await settingsCdp.waitFor<string | false>(
          `(() => {
            const b = (document.getElementById('hh-campp-badge')?.textContent || '').trim();
            return b.includes('voice_hint_only (AAL0)') ? b : false;
          })()`,
          15_000,
          "CAM++ AAL0 badge",
        );
        expect(badgeText).toContain("voice_hint_only (AAL0)");

        // 2. Enroll member "alice" via real Settings UI
        await settingsCdp.eval(`(() => {
          const iso = document.getElementById('hh-isolation-toggle');
          iso.checked = true;
          iso.dispatchEvent(new Event('change', { bubbles: true }));
          document.getElementById('hh-member-id').value = 'alice';
          document.getElementById('hh-member-name').value = 'Alice';
          document.getElementById('hh-member-role').value = 'member';
          document.getElementById('hh-enroll-member-btn').click();
        })()`);
        const membersRendered = await settingsCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('hh-members-list')?.textContent || '').trim();
            return t.includes('Alice (alice)') ? t : false;
          })()`,
          15_000,
          "Enrolled member Alice",
        );
        expect(membersRendered).toContain("member:alice");

        // 3. Run live speaker confidence test for Alice
        await settingsCdp.eval(`(() => {
          document.getElementById('hh-test-room-id').value = 'living_room';
          document.getElementById('hh-test-probe-target').value = 'alice';
          document.getElementById('hh-test-speaker-btn').click();
        })()`);
        const confText = await settingsCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('hh-confidence-indicator')?.textContent || '').trim();
            return t.includes('Alice') && t.includes('authTier=voice_hint_only') ? t : false;
          })()`,
          15_000,
          "Live speaker confidence indicator for Alice",
        );
        expect(confText).toContain("authTier=voice_hint_only");

        // 4. Inspect & 1-click Wipe member:alice partition with SHA-256 receipt
        await settingsCdp.eval(`(() => {
          document.getElementById('hh-inspect-partition-input').value = 'member:alice';
          document.getElementById('hh-inspect-partition-btn').click();
        })()`);
        const inspectText = await settingsCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('hh-inspect-output')?.textContent || '').trim();
            return t.includes('member:alice') && t.includes('HKDF epoch') ? t : false;
          })()`,
          10_000,
          "Partition metadata inspection",
        );
        expect(inspectText).toContain("member:alice");

        await settingsCdp.eval(`(() => {
          const btn = document.querySelector('#hh-members-list button[data-action="wipe"][data-member-id="alice"]');
          if (btn) btn.click();
        })()`);
        const wipeText = await settingsCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('hh-wipe-receipts-list')?.textContent || '').trim();
            return t.includes('member:alice wiped') && t.includes('HKDF shredded') ? t : false;
          })()`,
          10_000,
          "Member partition wipe receipt",
        );
        expect(wipeText).toContain("HKDF shredded");

        // 5. Toggle Instant Guest Mode and confirm fail-closed badge
        await settingsCdp.eval(`(() => {
          const gm = document.getElementById('hh-guest-mode-toggle');
          gm.checked = true;
          gm.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        const guestBadge = await settingsCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('hh-mode-badge')?.textContent || '').trim();
            return t.includes('Instant Guest Mode ACTIVE') ? t : false;
          })()`,
          10_000,
          "Instant Guest Mode badge",
        );
        expect(guestBadge).toContain("Instant Guest Mode ACTIVE");

        // 6. Test opt-in CC-BY-4.0 diarization consent gate
        await settingsCdp.eval(`(() => {
          const en = document.getElementById('hh-diarization-enabled');
          en.checked = true;
          en.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        const blockedDiar = await settingsCdp.waitFor<boolean>(
          `(() => {
            const en = document.getElementById('hh-diarization-enabled');
            const st = (document.getElementById('hh-diarization-status')?.textContent || '');
            return en && en.checked === false && st.includes('CC-BY-4.0');
          })()`,
          10_000,
          "Diarization blocked without CC-BY-4.0 consent",
        );
        expect(blockedDiar).toBe(true);

        await settingsCdp.eval(`(() => {
          const consent = document.getElementById('hh-diarization-consent');
          consent.checked = true;
          consent.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await settingsCdp.waitFor<boolean>(
          "document.getElementById('hh-diarization-consent')?.checked === true",
          10_000,
        );
        await settingsCdp.eval(`(() => {
          const en = document.getElementById('hh-diarization-enabled');
          en.checked = true;
          en.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        const enabledDiar = await settingsCdp.waitFor<string | false>(
          `(() => {
            const st = (document.getElementById('hh-diarization-status')?.textContent || '');
            return st.includes('Enabled') ? st : false;
          })()`,
          10_000,
          "Diarization enabled after CC-BY-4.0 consent",
        );
        expect(enabledDiar).toContain("pyannote/speaker-diarization-community-1");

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

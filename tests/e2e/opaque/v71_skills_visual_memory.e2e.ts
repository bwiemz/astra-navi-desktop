import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  VISUAL_EPISODIC_COMPARTMENT_ID,
  VISUAL_EPISODIC_DB_FILE,
  VISUAL_EPISODIC_THUMBS_SEALED_FILE,
  type VisualPixelBuffer,
} from "../../../src/core/memoryConnectors/index.ts";
import type { ObservedTrajectory } from "../../../src/core/skillCompiler.ts";
import { induceSkillsDuringSleepTime } from "../../../src/core/skillEvolution.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type { MemoryV7SnapshotView } from "../../../src/shared/v71MemoryIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v7.1 Track 2 Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v71_skills_visual_memory.e2e.ts`).
 *
 * Exercises the Settings *Memory, Skills & Visual History* panel (`#slot-memory-v7`,
 * `#memory-v7-root`, `#memory-v7-skills-list`, `#memory-v7-visual-enabled`,
 * `#memory-v7-visual-thumbs-enabled`, `#memory-v7-visual-retention-days`,
 * `#memory-v7-forget-15m-btn`, `#memory-v7-forget-app-input`, `#memory-v7-forget-app-btn`,
 * `#memory-v7-shred-visual-btn`, `#memory-v7-erasure-receipt`, `#memory-v7-provenance-section`)
 * end-to-end across BOTH:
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

function makeSyntheticPixels(seed: number): VisualPixelBuffer {
  const width = 32;
  const height = 18;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const v = ((x * (seed + 7) + y * (seed * 3 + 11)) % 256) & 0xff;
      const off = (y * width + x) * 4;
      data[off] = v;
      data[off + 1] = (v + 30) & 0xff;
      data[off + 2] = (v + 90) & 0xff;
      data[off + 3] = 255;
    }
  }
  return { data, width, height, channels: 4 };
}

function makeSeedTrajectory(workspace: string): ObservedTrajectory {
  return {
    taskKey: "e2e-v71-workspace-audit",
    title: "Audit workspace notes and inspect git status",
    steps: [
      {
        tool: "read_file",
        args: { path: `${workspace}/README.md` },
        grantedCapabilities: ["fs.read.workspace"],
        ok: true,
        outputSample: "README verified",
      },
      {
        tool: "list_dir",
        args: { path: workspace },
        grantedCapabilities: ["fs.read.workspace"],
        ok: true,
        outputSample: "listed workspace files",
      },
    ],
    at: new Date(Date.UTC(2026, 11, 18, 12, 0, 0)).toISOString(),
    readOutsideText: false,
    mcpTaint: false,
    visualTaint: false,
    provenanceClass: "owner_direct",
    sourceTurnId: "turn-e2e-v71-seed",
  };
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

describe("Phase v7.1 Track 2 Dual-Mode E2E: Settings Memory, Skills & Visual History", () => {
  it(
    "[Tier 2][v7.1] exercises procedural skill ratification/revocation/recalibration, default-OFF visual episodic + thumbnail opt-in toggles, and 1-click Forget 15m / Forget App / Shred Visual Memory receipts end-to-end",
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
      expect(settingsPreloadSrc).toContain("settings:memory-v7-snapshot");
      expect(settingsPreloadSrc).toContain("settings:memory-v7-skill-ratify");
      expect(settingsPreloadSrc).toContain("settings:memory-v7-visual-configure");
      expect(settingsPreloadSrc).toContain("settings:memory-v7-visual-shred");
      expect(settingsHtml).toContain("slot-memory-v7");

      const tmpRoot = join(tmpdir(), `astra-v71-skills-vis-e2e-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const daemonSocket = join(tmpRoot, "daemon.sock");
      const passphrase = "v71-e2e-skills-visual-passphrase";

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
          encryptionPassphrase: passphrase,
        });
        activeDaemon = daemon;
        await daemon.start();

        const ctrl = daemon.getMemoryV7();
        const timeline = daemon.getScreenTimeline();
        const procStore = daemon.getProceduralSkills();
        expect(procStore).not.toBeNull();
        expect(timeline).not.toBeNull();

        // Default OFF check (CLM-60: 0 visual db / thumb files on cold boot)
        const snap0 = await ctrl.getSnapshot();
        expect(snap0.locked).toBe(false);
        expect(snap0.visual.enabled).toBe(false);
        expect(snap0.visual.visualThumbnailsEnabled).toBe(false);
        expect(existsSync(join(dataDir, VISUAL_EPISODIC_DB_FILE))).toBe(false);
        expect(existsSync(join(dataDir, VISUAL_EPISODIC_THUMBS_SEALED_FILE))).toBe(false);

        // Compile 1 clean trajectory into proposed procedural skill (real WASI-0.3 dry-run)
        const induced = await induceSkillsDuringSleepTime({
          trajectories: [makeSeedTrajectory(workspaceDir)],
          proceduralSkillStore: procStore,
          minSteps: 2,
          minRunsPerTask: 1,
        });
        expect(induced.compiledCount).toBe(1);
        const skill = induced.proposedSkills[0];
        if (!skill) throw new Error("Expected induced procedural skill");
        expect(skill.state).toBe("proposed");

        // Exercise Ratify -> Revoke -> Recalibrate -> Ratify through daemon controller
        const ratified = await ctrl.ratifySkill({
          id: skill.id,
          expectedComponentSha256: skill.componentSha256,
        });
        expect(ratified.ok).toBe(true);
        expect(ratified.skill?.state).toBe("active");

        const revoked = await ctrl.revokeSkill({ id: skill.id, reason: "headless e2e audit" });
        expect(revoked.ok).toBe(true);
        expect(revoked.skill?.state).toBe("revoked");

        const recal = await ctrl.recalibrateSkill({ id: skill.id });
        expect(recal.ok).toBe(true);
        expect(recal.skill?.state).toBe("proposed");

        // Enable opt-in visual episodic memory + explicit second thumbnail toggle + 14d TTL
        const cfgRes = await ctrl.configureVisual({
          enabled: true,
          visualThumbnailsEnabled: true,
          visualRetentionDays: 14,
        });
        expect(cfgRes.ok).toBe(true);
        expect(cfgRes.visual?.enabled).toBe(true);
        expect(cfgRes.visual?.visualThumbnailsEnabled).toBe(true);
        expect(cfgRes.visual?.visualRetentionDays).toBe(14);

        // Capture real visual frames with PII canaries through ScreenTimelineConnector
        if (!timeline) throw new Error("Expected ScreenTimelineConnector on daemon");
        const cap1 = await timeline.captureFrame({
          app: "firefox",
          title: "Release Notes",
          pixels: makeSyntheticPixels(1),
          accessibilityText: "Token sk-live-secret1234567890abcd and SSN 123-45-6789",
          thumbnailBytes: Buffer.from("HEADLESS_THUMB_FIREFOX_01"),
        });
        expect(cap1.recorded).toBe(true);
        expect(cap1.persisted).toBe(true);
        expect(cap1.record?.redactedText).not.toContain("sk-live-secret1234567890abcd");
        expect(cap1.record?.redactedText).not.toContain("123-45-6789");
        expect(cap1.thumbnailStored).toBe(true);

        const cap2 = await timeline.captureFrame({
          app: "vscode",
          title: "main.ts",
          pixels: makeSyntheticPixels(9),
          accessibilityText: "Working on procedural skill compilation",
          thumbnailBytes: Buffer.from("HEADLESS_THUMB_VSCODE_02"),
        });
        expect(cap2.recorded).toBe(true);
        expect(cap2.persisted).toBe(true);

        // 1-click Forget App -> Forget 15m -> Shred Visual Memory
        const forgetApp = await ctrl.forgetVisualApp("firefox");
        expect(forgetApp.ok).toBe(true);
        expect(forgetApp.result?.verified).toBe(true);
        expect(forgetApp.result?.purgedRows).toBe(1);

        const forget15m = await ctrl.forgetVisualRecent(15);
        expect(forget15m.ok).toBe(true);
        expect(forget15m.result?.verified).toBe(true);
        expect(forget15m.result?.purgedRows).toBe(1);

        const shred = await ctrl.shredVisual();
        expect(shred.ok).toBe(true);
        expect(shred.result?.verified).toBe(true);
        expect(shred.result?.hkdfKeyShredded).toBe(true);
        expect(shred.result?.residualRows).toBe(0);
        expect(shred.snapshot?.visual.compartmentId).toBe(VISUAL_EPISODIC_COMPARTMENT_ID);
        expect(shred.snapshot?.visual.compartmentEpoch).toBeGreaterThanOrEqual(2);
        return;
      }

      // ── Mode A: Live Built Electron 45 CDP Execution on 127.0.0.1 ──
      // Seed 1 clean proposed procedural skill into encrypted SQLite using the exact same passphrase
      // (while keeping Visual Episodic Memory strictly Default OFF!).
      const seedDaemon = new AstraDaemon({
        dataDirOverride: dataDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: passphrase,
      });
      await seedDaemon.start();
      let seededSkillId: string;
      let seededSha: string;
      try {
        const procStore = seedDaemon.getProceduralSkills();
        expect(procStore).not.toBeNull();
        const induced = await induceSkillsDuringSleepTime({
          trajectories: [makeSeedTrajectory(workspaceDir)],
          proceduralSkillStore: procStore,
          minSteps: 2,
          minRunsPerTask: 1,
        });
        expect(induced.compiledCount).toBe(1);
        const firstSeeded = induced.proposedSkills[0];
        if (!firstSeeded) throw new Error("Expected seeded procedural skill");
        seededSkillId = firstSeeded.id;
        seededSha = firstSeeded.componentSha256;
      } finally {
        await seedDaemon.stop();
      }
      expect(existsSync(join(dataDir, VISUAL_EPISODIC_DB_FILE))).toBe(false);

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
        ASTRA_NAVI_PASSPHRASE: passphrase,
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

        // Wait for ESM hydration before clicking any control!
        await settingsCdp.waitFor<boolean>(
          `Boolean(
            window.aichanSettings &&
            window.aichanSettings.memoryV7 &&
            document.getElementById('memory-v7-root') &&
            document.getElementById('memory-v7-provenance-section') &&
            (document.getElementById('memory-v7-status')?.textContent || '').startsWith('Ready (') &&
            document.querySelector('[data-skill-id="${seededSkillId}"]')
          )`,
          25_000,
          "Settings Memory v7 panel ESM hydrated with seeded skill",
        );

        // Dismiss onboarding wizard if shown & activate Memory & Files tab
        await settingsCdp.eval(`(() => {
          const skip = document.getElementById('wiz-skip');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden && skip) skip.click();
          const tab = document.getElementById('cc-tab-memory');
          if (tab) tab.click();
        })()`);

        // Verify Default OFF visual episodic toggles & Track 1 provenance mount container
        const initialUi = await settingsCdp.eval<{
          visualEnabled: boolean;
          thumbsEnabled: boolean;
          thumbsDisabled: boolean;
          hasProvenanceMount: boolean;
          skillCardText: string;
          skillState: string | null;
        }>(`(() => {
          const v = document.getElementById('memory-v7-visual-enabled');
          const t = document.getElementById('memory-v7-visual-thumbs-enabled');
          const card = document.querySelector('[data-skill-id="${seededSkillId}"]');
          return {
            visualEnabled: Boolean(v && v.checked),
            thumbsEnabled: Boolean(t && t.checked),
            thumbsDisabled: Boolean(t && t.disabled),
            hasProvenanceMount: Boolean(document.getElementById('memory-v7-provenance-section')),
            skillCardText: card ? (card.textContent || '') : '',
            skillState: card ? card.getAttribute('data-skill-state') : null,
          };
        })()`);
        expect(initialUi.visualEnabled).toBe(false);
        expect(initialUi.thumbsEnabled).toBe(false);
        expect(initialUi.thumbsDisabled).toBe(true);
        expect(initialUi.hasProvenanceMount).toBe(true);
        expect(initialUi.skillState).toBe("proposed");
        expect(initialUi.skillCardText).toContain(seededSha.slice(0, 12));
        expect(initialUi.skillCardText).toContain("0 ok / 0 fail");

        // 1. Click Ratify -> verify state becomes "active"
        await settingsCdp.eval(`(() => {
          const btn = document.querySelector('[data-skill-id="${seededSkillId}"] [data-action="ratify"]');
          if (!btn) throw new Error('Missing Ratify button');
          btn.click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `document.querySelector('[data-skill-id="${seededSkillId}"]')?.getAttribute('data-skill-state') === 'active'`,
          15_000,
          "Skill transitioned proposed -> active via Ratify click",
        );

        // 2. Click Revoke -> verify state becomes "revoked"
        await settingsCdp.eval(`(() => {
          const btn = document.querySelector('[data-skill-id="${seededSkillId}"] [data-action="revoke"]');
          if (!btn) throw new Error('Missing Revoke button');
          btn.click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `document.querySelector('[data-skill-id="${seededSkillId}"]')?.getAttribute('data-skill-state') === 'revoked'`,
          15_000,
          "Skill transitioned active -> revoked via Revoke click",
        );

        // 3. Click Recalibrate -> verify state returns to "proposed"
        await settingsCdp.eval(`(() => {
          const btn = document.querySelector('[data-skill-id="${seededSkillId}"] [data-action="recalibrate"]');
          if (!btn) throw new Error('Missing Recalibrate button');
          btn.click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `document.querySelector('[data-skill-id="${seededSkillId}"]')?.getAttribute('data-skill-state') === 'proposed'`,
          15_000,
          "Skill transitioned revoked -> proposed via Recalibrate click",
        );

        // 4. Enable Visual Episodic Master Toggle -> verify second thumbnail toggle unlocks
        await settingsCdp.eval(`(() => {
          const v = document.getElementById('memory-v7-visual-enabled');
          v.checked = true;
          v.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(() => {
            const st = document.getElementById('memory-v7-visual-status');
            const t = document.getElementById('memory-v7-visual-thumbs-enabled');
            return Boolean(st && st.dataset.enabled === 'true' && t && !t.disabled);
          })()`,
          15_000,
          "Visual Episodic Master Toggle enabled in Settings UI",
        );

        // 5. Enable explicit second opt-in Thumbnail Ring-Buffer toggle + change retention to 14 days
        await settingsCdp.eval(`(() => {
          const t = document.getElementById('memory-v7-visual-thumbs-enabled');
          t.checked = true;
          t.dispatchEvent(new Event('change', { bubbles: true }));
          const sel = document.getElementById('memory-v7-visual-retention-days');
          sel.value = '14';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(() => {
            const txt = (document.getElementById('memory-v7-visual-status')?.textContent || '');
            return txt.includes('Thumbnails ON') && txt.includes('TTL 14d');
          })()`,
          15_000,
          "Thumbnail ring-buffer ON and 14d TTL persisted in Settings UI",
        );

        // 6. Click 1-click "Forget last 15m" -> verified receipt rendered
        await settingsCdp.eval(`document.getElementById('memory-v7-forget-15m-btn').click()`);
        await settingsCdp.waitFor<boolean>(
          `(() => {
            const txt = (document.getElementById('memory-v7-erasure-receipt')?.textContent || '');
            return txt.includes('Verified SHA-256 Receipt') && txt.includes('Scope: last_minutes') && txt.includes('Residual: 0');
          })()`,
          15_000,
          "Forget last 15m verified ErasureCascadeReceipt rendered",
        );

        // 7. Enter "firefox" and click "Forget App" -> verified receipt rendered
        await settingsCdp.eval(`(() => {
          const inp = document.getElementById('memory-v7-forget-app-input');
          inp.value = 'firefox';
          document.getElementById('memory-v7-forget-app-btn').click();
        })()`);
        await settingsCdp.waitFor<boolean>(
          `(() => {
            const txt = (document.getElementById('memory-v7-erasure-receipt')?.textContent || '');
            return txt.includes('Verified SHA-256 Receipt') && txt.includes('Scope: app') && txt.includes('Residual: 0');
          })()`,
          15_000,
          "Forget App firefox verified ErasureCascadeReceipt rendered",
        );

        // 8. Click "Shred Visual Memory" -> HKDF key shredded + epoch incremented + verified receipt
        await settingsCdp.eval(`document.getElementById('memory-v7-shred-visual-btn').click()`);
        await settingsCdp.waitFor<boolean>(
          `(() => {
            const txt = (document.getElementById('memory-v7-erasure-receipt')?.textContent || '');
            return (
              txt.includes('Verified SHA-256 Receipt') &&
              txt.includes('Scope: shred_all') &&
              txt.includes('HKDF key shredded: yes') &&
              txt.includes('Residual: 0')
            );
          })()`,
          15_000,
          "Shred Visual Memory verified ErasureCascadeReceipt rendered",
        );

        const finalSnap = await settingsCdp.eval<MemoryV7SnapshotView>(
          `window.aichanSettings.memoryV7.snapshot()`,
        );
        expect(finalSnap.locked).toBe(false);
        expect(finalSnap.visual.enabled).toBe(true);
        expect(finalSnap.visual.visualThumbnailsEnabled).toBe(true);
        expect(finalSnap.visual.visualRetentionDays).toBe(14);
        expect(finalSnap.visual.compartmentId).toBe(VISUAL_EPISODIC_COMPARTMENT_ID);
        expect(finalSnap.visual.compartmentEpoch).toBeGreaterThanOrEqual(2);
        expect(finalSnap.lastReceipt?.verified).toBe(true);
        expect(finalSnap.lastReceipt?.hkdfKeyShredded).toBe(true);
        expect(finalSnap.lastReceipt?.residualRows).toBe(0);

        expect(
          settingsCdp.pageExceptions,
          `Settings page exceptions: ${stderrLines.join("")}`,
        ).toEqual([]);
      } finally {
        settingsCdp?.close();
        stageCdp.close();
      }
    },
    testLimit(120_000),
  );
});

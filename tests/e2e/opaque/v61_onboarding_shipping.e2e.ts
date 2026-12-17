import { spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildUnifiedBetaReportPreview,
  saveUnifiedBetaReport,
} from "../../../src/core/betaReport.ts";
import { EncryptedStore } from "../../../src/core/encryptedStore.ts";
import { assessHardwareFit } from "../../../src/core/hardwareFit.ts";
import {
  buildExplicitLocalServerBindPatch,
  discoverLocalInferenceServers,
} from "../../../src/core/localServerDiscovery.ts";
import {
  createBinaryDeltaPatch,
  generateMacDeltaFeed,
  signMacDeltaPackage,
  SignedUpdater,
} from "../../../src/core/signedUpdater.ts";
import {
  TwoStageOnboardingManager,
  type OnboardingModelArtifact,
} from "../../../src/core/twoStageOnboarding.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v6.1 Track 2 Dual-Mode Live Electron E2E Proof
 * (`tests/e2e/opaque/v61_onboarding_shipping.e2e.ts`).
 *
 * Exercises:
 *   1. Built Electron artifacts (`out/main/index.js`, `out/preload/settings.cjs` with `0` preload
 *      chunks, `out/renderer/settings.html`)
 *   2. Visual Hardware-Fit Badge ("Fits 100% in VRAM" / "Partial RAM offload" / "Use local server")
 *   3. Strictly Loopback (`127.0.0.1`) Local Server Auto-Discovery UI (explicit user-click scan)
 *   4. Two-Stage `< 90s` Instant-Warmup Progress + Turn-Boundary Hot-Swap UI/runtime
 *   5. Unified "Review & Share Beta Report" Drawer (read-only scrubbed JSON preview with 0 canary
 *      leaks -> explicit local save + GitHub Issue URL generation)
 *   6. Squirrel.Mac `BinaryDelta` corrupt-delta automatic fallback to verified full `.zip`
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
const activeHttpServers: HttpServer[] = [];

afterEach(async () => {
  while (activeHttpServers.length > 0) {
    const srv = activeHttpServers.pop();
    if (srv) await new Promise<void>((done) => srv.close(() => done()));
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

describe("Phase v6.1 Track 2 Dual-Mode E2E: Onboarding, Local Discovery, Two-Stage Warmup & Beta Report Drawer", () => {
  it(
    "[Tier 2][v6.1] verifies Hardware-Fit badge, loopback local-server discovery, two-stage warmup UI, and Review & Share Beta Report drawer end-to-end",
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
      expect(preloadSettingsSrc).toContain("onboarding:hardware-fit");
      expect(preloadSettingsSrc).toContain("onboarding:discover-local-servers");
      expect(preloadSettingsSrc).toContain("onboarding:two-stage-start");
      expect(preloadSettingsSrc).toContain("beta-report:preview");
      expect(preloadSettingsSrc).toContain("beta-report:save");
      expect(rendererSettingsHtml).toContain("slot-onboarding-v61");
      expect(rendererSettingsHtml).toContain("slot-updates-diagnostics");

      const tmpRoot = join(tmpdir(), `astra-v61-e2e-${Date.now()}-${process.pid}`);
      activeTmpRoot = tmpRoot;
      const fakeHome = join(tmpRoot, "home");
      const xdgConfig = join(tmpRoot, "xdg-config");
      const xdgData = join(tmpRoot, "xdg-data");
      const xdgCache = join(tmpRoot, "xdg-cache");
      const dataDir = join(tmpRoot, "data");
      const workspaceDir = join(tmpRoot, "workspace");
      const modelsDir = join(tmpRoot, "models");
      const exportDir = join(tmpRoot, "exports");
      const daemonSocket = join(tmpRoot, "daemon.sock");

      await Promise.all([
        mkdir(fakeHome, { recursive: true }),
        mkdir(xdgConfig, { recursive: true }),
        mkdir(xdgData, { recursive: true }),
        mkdir(xdgCache, { recursive: true }),
        mkdir(dataDir, { recursive: true }),
        mkdir(workspaceDir, { recursive: true }),
        mkdir(modelsDir, { recursive: true }),
        mkdir(exportDir, { recursive: true }),
      ]);

      // Forced offline headless CI fallback (also runs when Electron binary is not downloaded).
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        // 1. Hardware-Fit badge calculation
        const fit = assessHardwareFit({
          totalVramBytes: 16 * 1024 ** 3,
          freeVramBytes: 15 * 1024 ** 3,
          systemRamBytes: 32 * 1024 ** 3,
          gpuName: "CI Reference GPU 16GB",
          modelTier: "standard",
        });
        expect(fit.badgeLabel).toBe("Fits 100% in VRAM");
        expect(fit.estimatedStage1SecondsAt100Mbps).toBeLessThan(90);

        // 2. Real loopback 127.0.0.1 ephemeral local server discovery + explicit click bind
        const mockOllama = createHttpServer((req, res) => {
          if (req.url === "/api/tags") {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ models: [{ name: "qwen3.5:9b" }] }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
        await new Promise<void>((r) => mockOllama.listen(0, "127.0.0.1", () => r()));
        activeHttpServers.push(mockOllama);
        const ollamaAddr = mockOllama.address();
        if (!ollamaAddr || typeof ollamaAddr === "string") throw new Error("Bind failed");

        const discovery = await discoverLocalInferenceServers({
          targets: [
            {
              id: "ollama",
              label: "Ollama (CI E2E)",
              host: "127.0.0.1",
              port: ollamaAddr.port,
              baseUrl: `http://127.0.0.1:${ollamaAddr.port}/v1`,
              modelsPath: "/api/tags",
            },
          ],
        });
        expect(discovery.loopbackOnly).toBe(true);
        expect(discovery.autoBound).toBe(false);
        expect(discovery.reachableCount).toBe(1);
        const bound = buildExplicitLocalServerBindPatch({
          serverKind: "ollama",
          baseUrl: `http://127.0.0.1:${ollamaAddr.port}/v1`,
          model: "qwen3.5:9b",
          explicitUserClick: true,
        });
        expect(bound.inference.provider).toBe("openai-compatible");

        // 3. Real Range-resumable Two-Stage Instant-Warmup + Turn-Boundary Hot-Swap
        const s1Bytes = Buffer.alloc(32 * 1024, 0x41);
        const s2Bytes = Buffer.alloc(64 * 1024, 0x42);
        const rangeSrv = createHttpServer((req, res) => {
          const payload = req.url === "/s1.gguf" ? s1Bytes : s2Bytes;
          const range = req.headers["range"];
          if (typeof range === "string" && range.startsWith("bytes=")) {
            const start = Number(range.slice(6).split("-")[0]);
            const slice = payload.subarray(start);
            res.writeHead(206, {
              "Content-Length": String(slice.length),
              "Content-Range": `bytes ${start}-${payload.length - 1}/${payload.length}`,
            });
            res.end(slice);
            return;
          }
          res.writeHead(200, { "Content-Length": String(payload.length) });
          res.end(payload);
        });
        await new Promise<void>((r) => rangeSrv.listen(0, "127.0.0.1", () => r()));
        activeHttpServers.push(rangeSrv);
        const rAddr = rangeSrv.address();
        if (!rAddr || typeof rAddr === "string") throw new Error("Range bind failed");
        const rOrigin = `http://127.0.0.1:${rAddr.port}`;

        const s1: OnboardingModelArtifact = {
          id: "qwen3.5-0.8b-vl",
          label: "Stage 1 0.8B",
          fileName: "stage1.gguf",
          url: `${rOrigin}/s1.gguf`,
          sizeBytes: s1Bytes.length,
          sha256: createHash("sha256").update(s1Bytes).digest("hex"),
        };
        const s2: OnboardingModelArtifact = {
          id: "standard",
          label: "Stage 2 9B",
          fileName: "stage2.gguf",
          url: `${rOrigin}/s2.gguf`,
          sizeBytes: s2Bytes.length,
          sha256: createHash("sha256").update(s2Bytes).digest("hex"),
        };
        await writeFile(join(modelsDir, "stage2.gguf.part"), s2Bytes.subarray(0, 16 * 1024));
        const mgr = new TwoStageOnboardingManager({ modelsDir, allowedOrigins: [rOrigin] });
        const snap = await mgr.start({ stage1Artifact: s1, stage2Artifact: s2 });
        expect(snap.state).toBe("complete");
        expect(snap.hotSwapState).toBe("swapped");
        expect(snap.stage2?.resumedFromBytes).toBe(16 * 1024);

        // 4. Squirrel.Mac BinaryDelta corrupt-delta automatic fallback to verified full .zip
        const { publicKey, privateKey } = generateKeyPairSync("ed25519");
        const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
        const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
        const enc = new EncryptedStore({ dataDir, passphrase: "v61-e2e-headless-passphrase" });
        const baseZip = Buffer.from("MAC_V1_0_0_PAYLOAD", "utf8");
        const nextZip = Buffer.from("MAC_V1_1_0_PAYLOAD_VERIFIED", "utf8");
        const validDelta = createBinaryDeltaPatch(baseZip, nextZip);
        const badDelta = Buffer.from(validDelta);
        badDelta[badDelta.length - 1] = (badDelta[badDelta.length - 1] ?? 0) ^ 0xff;
        const feed = generateMacDeltaFeed({
          version: "1.1.0",
          arch: "arm64",
          sequenceNumber: 2,
          fullZipUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra-1.1.0-arm64-mac.zip",
          fullZipSha256: createHash("sha256").update(nextZip).digest("hex"),
          fullZipSizeBytes: nextZip.length,
          deltas: [
            {
              fromVersion: "1.0.0",
              deltaUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.1.0/Astra-1.0.0-to-1.1.0.delta",
              deltaSha256: createHash("sha256").update(validDelta).digest("hex"),
              deltaSizeBytes: validDelta.length,
              deltaSignature: signMacDeltaPackage(validDelta, privPem),
            },
          ],
          privateKeyPem: privPem,
        });
        const updater = new SignedUpdater({
          encryptedStore: enc,
          currentVersion: "1.0.0",
          trustedPublicKeysPem: [pubPem],
          stagingDir: join(tmpRoot, "updater-staging"),
          externalRecoveryDir: join(tmpRoot, "recovery"),
          platform: "darwin",
          arch: "arm64",
        });
        const fallback = await updater.stageMacBinaryDeltaUpdate({
          rawFeed: feed,
          baseArchiveBytes: baseZip,
          deltaBytes: badDelta,
          fullZipBytes: nextZip,
        });
        expect(fallback.ok).toBe(true);
        if (fallback.ok) {
          expect(fallback.fallbackTriggered).toBe(true);
          expect(fallback.fallbackAudit?.fallbackSucceeded).toBe(true);
        }

        // 5. Unified Beta Report preview + zero-leak save
        const canary = "sk-proj-V61E2EHEADLESSCANARY123456789";
        const reportPreview = buildUnifiedBetaReportPreview({
          appVersion: "1.0.0-beta.3",
          category: "other",
          note: `Headless E2E canary ${canary} for dev@corp.example`,
          forbiddenLiterals: [canary],
        });
        expect(reportPreview.piiAudit.passed).toBe(true);
        expect(reportPreview.serializedJson).not.toContain(canary);
        const savedReport = await saveUnifiedBetaReport(exportDir, reportPreview, {
          expectedDigest: reportPreview.previewDigest,
          dataDir,
        });
        expect(existsSync(savedReport.path)).toBe(true);
        return;
      }

      // ── Live Built Electron CDP E2E Path ────────────────────────────────────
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
        ASTRA_NAVI_PASSPHRASE: "v61-e2e-isolated-test-passphrase",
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
          "Boolean(window.aichanSettings && window.aichanSettings.onboardingShipping && document.getElementById('wiz-hw-fit-badge') && document.getElementById('beta-report-drawer-section'))",
        );

        // 1. Open Setup Wizard Step 1 and verify Visual Hardware-Fit Badge renders a valid tier
        await settingsCdp.eval(`
          const openWiz = document.getElementById('open-wizard');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && wiz.hidden && openWiz) openWiz.click();
        `);
        const fitLabel = await settingsCdp.waitFor<string | false>(
          `(() => {
            const b = document.getElementById('wiz-hw-fit-badge');
            const t = b ? (b.textContent || '').trim() : '';
            return ['Fits 100% in VRAM', 'Partial RAM offload', 'Use local server'].includes(t) ? t : false;
          })()`,
          15_000,
          "Hardware-Fit badge label",
        );
        expect(["Fits 100% in VRAM", "Partial RAM offload", "Use local server"]).toContain(fitLabel);

        // 2. Click Scan 127.0.0.1 Local Servers explicitly and verify loopback scan completes
        await settingsCdp.eval("document.getElementById('wiz-discover-local-btn').click()");
        const discoverStatus = await settingsCdp.waitFor<string | false>(
          `(() => {
            const el = document.getElementById('wiz-discover-local-status');
            const t = el ? (el.textContent || '') : '';
            return (t.includes('Found ') || t.includes('Scanned 127.0.0.1')) ? t : false;
          })()`,
          15_000,
          "Loopback local server scan status",
        );
        expect(discoverStatus).toContain("127.0.0.1");

        // 3. Verify Two-Stage Warmup controls & hot-swap badge are mounted cleanly
        const twoStageUi = await settingsCdp.eval<{
          hasStage1Bar: boolean;
          hasStage2Bar: boolean;
          hotSwapText: string;
        }>(`({
          hasStage1Bar: Boolean(document.getElementById('wiz-two-stage-stage1-bar')),
          hasStage2Bar: Boolean(document.getElementById('wiz-two-stage-stage2-bar')),
          hotSwapText: (document.getElementById('wiz-two-stage-hotswap-badge')?.textContent || '').trim(),
        })`);
        expect(twoStageUi.hasStage1Bar).toBe(true);
        expect(twoStageUi.hasStage2Bar).toBe(true);
        expect(twoStageUi.hotSwapText).toContain("Hot-swap:");

        // Close wizard, open Review & Share Beta Report drawer
        await settingsCdp.eval("document.getElementById('wiz-skip').click()");
        await settingsCdp.eval("document.getElementById('beta-report-drawer-open-btn').click()");
        await settingsCdp.waitFor<boolean>(
          "Boolean(document.getElementById('beta-report-drawer') && !document.getElementById('beta-report-drawer').hidden)",
        );

        // Verify Save & GitHub buttons stay disabled BEFORE preview
        const disabledBefore = await settingsCdp.eval<{ save: boolean; gh: boolean }>(`({
          save: Boolean(document.getElementById('beta-report-save-btn')?.disabled),
          gh: Boolean(document.getElementById('beta-report-github-btn')?.disabled),
        })`);
        expect(disabledBefore.save).toBe(true);
        expect(disabledBefore.gh).toBe(true);

        // Plant canaries into the note and click Build Scrubbed Preview
        const canaryKey = "sk-proj-LIVEELCTRONDRAWERCANARY123456";
        const canaryPat = "ghp_LiveElectronCanary1234567890abcd";
        await settingsCdp.eval(`(() => {
          const note = document.getElementById('beta-report-note');
          note.value = 'Live E2E beta report test with ${canaryKey} and ${canaryPat} for live@corp.example';
          note.dispatchEvent(new Event('input', { bubbles: true }));
          document.getElementById('beta-report-preview-btn').click();
        })()`);

        const previewJson = await settingsCdp.waitFor<string | false>(
          `(() => {
            const pre = document.getElementById('beta-report-json-preview');
            if (!pre || pre.hidden) return false;
            const txt = pre.textContent || '';
            return txt.includes('astra-unified-beta-report') ? txt : false;
          })()`,
          15_000,
          "Scrubbed Beta Report JSON preview",
        );
        expect(previewJson).toContain('"zeroBackgroundTelemetry": true');
        expect(previewJson).not.toContain(canaryKey);
        expect(previewJson).not.toContain(canaryPat);
        expect(previewJson).not.toContain("live@corp.example");

        // Save locally via drawer button and verify file on disk has 0 leaked canaries
        await settingsCdp.eval("document.getElementById('beta-report-save-btn').click()");
        const saveStatus = await settingsCdp.waitFor<string | false>(
          `(() => {
            const st = document.getElementById('beta-report-drawer-status');
            const t = st ? (st.textContent || '') : '';
            return t.includes('Saved scrubbed Beta Report') ? t : false;
          })()`,
          15_000,
          "Saved scrubbed Beta Report confirmation",
        );
        const savedPath = /to (.+\.json)$/.exec(String(saveStatus))?.[1] ?? "";
        expect(savedPath.length).toBeGreaterThan(0);
        expect(existsSync(savedPath)).toBe(true);
        const diskReport = await readFile(savedPath, "utf8");
        expect(diskReport).not.toContain(canaryKey);
        expect(diskReport).not.toContain(canaryPat);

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

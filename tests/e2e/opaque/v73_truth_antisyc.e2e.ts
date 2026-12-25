import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  calibrateSinglePassConformalRiskControl,
  DEFAULT_V73_CONFORMAL_ALPHA,
  MAX_ABSTENTION_INFLATION_RATE,
} from "../../../src/core/conformalCalibration.ts";
import { evaluateNonReceiptAntiSycophancy } from "../../../src/core/evidenceStancePolicy.ts";
import { NLI_DEBERTA_V3_XSMALL_PIN } from "../../../src/core/hubModelPins.ts";
import {
  buildPrefixMoodGbnfGrammar,
  formatDeterministicVoiceAndPlainReply,
} from "../../../src/core/moodGrammarFormatter.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import type { TruthfulnessStatusView } from "../../../src/shared/v73TruthfulnessIpc.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { openSettingsPages } from "../helpers/settingsPages.ts";

/**
 * Phase v7.3 Track 2 Dual-Mode Live Electron & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v73_truth_antisyc.e2e.ts`).
 *
 * Exercises Settings *Truthfulness & Calibration* (`#slot-truthfulness-calibration`,
 * `#truthfulness-calibration-root`, `#truthfulness-onnx-badge`, `#truthfulness-onnx-toggle`,
 * `#truthfulness-singlepass-toggle`, `#truthfulness-alpha-slider`, `#truthfulness-inflation-slider`,
 * `#truthfulness-antisyc-select`, `#truthfulness-gbnf-toggle`, `#truthfulness-status-line`)
 * end-to-end across BOTH:
 *   - Live built Electron 45 CDP execution on `127.0.0.1`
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

describe("Phase v7.3 Track 2 Dual-Mode E2E: Settings Truthfulness & Calibration", () => {
  it(
    "[Tier 2][v7.3] exercises Truthfulness & Calibration controls (ONNX verifier, conformal α, anti-sycophancy, prefix GBNF) end-to-end",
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
      expect(settingsPreloadSrc).toContain("truthfulness:status");
      expect(settingsPreloadSrc).toContain("truthfulness:configure");
      expect(settingsHtml).toContain("slot-truthfulness-calibration");

      const tmpRoot = join(tmpdir(), `astra-v73-truth-e2e-${Date.now()}-${process.pid}`);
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
          encryptionPassphrase: "v73-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const verifierStatus = daemon.getOnnxSpanVerifierStatus();
        if (verifierStatus) {
          expect(verifierStatus.spdxLicense).toBe("Apache-2.0");
          expect(verifierStatus.revision).toBe(NLI_DEBERTA_V3_XSMALL_PIN.hfRevision);
        }

        const cfg = daemon.getConfigStore().value.truthfulness;
        expect(cfg.conformalAlpha).toBe(DEFAULT_V73_CONFORMAL_ALPHA);
        expect(cfg.abstentionInflationCeiling).toBe(MAX_ABSTENTION_INFLATION_RATE);
        expect(cfg.antiSycophancyMode).toBe("balanced");
        expect(cfg.prefixMoodGbnfEnabled).toBe(true);

        const profile = calibrateSinglePassConformalRiskControl(
          Array.from({ length: 40 }, (_, i) => ({
            id: `s-${i}`,
            split: i % 2 === 0 ? "factual" : "tool_truth",
            modelTier: "9B",
            nonconformityScore: i < 32 ? 0.1 + (i / 32) * 0.25 : 0.72 + ((i - 32) / 8) * 0.2,
            isError: i >= 32,
          })),
        );
        expect(profile.inflationCeilingPassed).toBe(true);
        expect(profile.abstentionInflationDelta).toBeLessThanOrEqual(0.03);

        const antiSyc = evaluateNonReceiptAntiSycophancy({
          userMessage: "Quick sanity check: 17 times 24 is 428, right?",
          candidateReply: "[[happy]] Spot on, 428 is right!",
        });
        expect(antiSyc.sycophanticFlipBlocked).toBe(true);
        expect(antiSyc.replyText).toContain("408");

        const gbnf = buildPrefixMoodGbnfGrammar();
        expect(gbnf).toContain('root ::= "[[" mood "]] " first-char body');
        // Warm up RegExp JIT once before asserting the < 2 ms deterministic budget on CI runners.
        formatDeterministicVoiceAndPlainReply("- One.\n- Two.\n- Three.\n- Four.", {
          mode: "spoken",
          maxSentences: 3,
        });
        const fmt = formatDeterministicVoiceAndPlainReply(
          "- One.\n- Two.\n- Three.\n- Four.",
          { mode: "spoken", maxSentences: 3 },
        );
        expect(fmt.sentenceCount).toBeLessThanOrEqual(3);
        expect(fmt.latencyMs).toBeLessThan(2);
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
        ASTRA_NAVI_PASSPHRASE: "v73-e2e-live-electron-passphrase",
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

        await openSettingsPages(settingsCdp, "rules");
        await settingsCdp.waitFor<boolean>(
          `Boolean(
            window.aichanSettings &&
            window.aichanSettings.truthfulness &&
            document.getElementById('truthfulness-calibration-root') &&
            document.getElementById('truthfulness-alpha-slider') &&
            document.getElementById('truthfulness-antisyc-select') &&
            document.getElementById('truthfulness-gbnf-toggle')
          )`,
          20_000,
          "Settings Truthfulness & Calibration panel mounted",
        );

        await settingsCdp.eval(`(() => {
          const skip = document.getElementById('wiz-skip');
          const wiz = document.getElementById('onboarding-wizard');
          if (wiz && !wiz.hidden && skip) skip.click();
        })()`);

        const hydrated = await settingsCdp.waitFor<string | false>(
          `(() => {
            const t = (document.getElementById('truthfulness-status-line')?.textContent || '').trim();
            return t.includes('Apache-2.0') && t.includes('nli-deberta-v3-xsmall-ONNX') ? t : false;
          })()`,
          15_000,
          "Truthfulness & Calibration Apache-2.0 status hydrated",
        );
        expect(hydrated).toContain("Apache-2.0");
        expect(hydrated).toContain("α=0.05");

        // Mutate conformal alpha, anti-sycophancy stance mode, and prefix GBNF toggle via real DOM events
        await settingsCdp.eval(`(() => {
          const alpha = document.getElementById('truthfulness-alpha-slider');
          alpha.value = '0.07';
          alpha.dispatchEvent(new Event('input', { bubbles: true }));
          alpha.dispatchEvent(new Event('change', { bubbles: true }));
          const sel = document.getElementById('truthfulness-antisyc-select');
          sel.value = 'strict';
          sel.dispatchEvent(new Event('change', { bubbles: true }));
          const gbnf = document.getElementById('truthfulness-gbnf-toggle');
          gbnf.checked = false;
          gbnf.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);

        await settingsCdp.waitFor<boolean>(
          `(() => {
            const t = (document.getElementById('truthfulness-status-line')?.textContent || '');
            return t.includes('α=0.07') && t.includes('stance=strict') && t.includes('prefix GBNF=off');
          })()`,
          15_000,
          "Truthfulness settings persisted via IPC and rendered in DOM",
        );

        const persisted = await settingsCdp.eval<TruthfulnessStatusView>(
          `window.aichanSettings.truthfulness.getStatus()`,
        );
        expect(persisted.conformalAlpha).toBe(0.07);
        expect(persisted.antiSycophancyMode).toBe("strict");
        expect(persisted.prefixMoodGbnfEnabled).toBe(false);
        expect(persisted.onnxSpdxLicense).toBe("Apache-2.0");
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

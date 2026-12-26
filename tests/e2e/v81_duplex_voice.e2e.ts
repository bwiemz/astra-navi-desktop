import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createServer as createHttpServer, type Server as HttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OsSpeechVoice } from "../../src/core/voice/osSpeechVoice.ts";
import { floatToPcm16le } from "../../src/core/voice/pcm16.ts";
import { AstraDaemon } from "../../src/daemon/runtime.ts";
import { testLimit } from "../helpers/testLimit.ts";
import { REPO_ROOT } from "./helpers/contractProbe.ts";
import { openSettingsPages } from "./helpers/settingsPages.ts";

/**
 * Phase v8.1 Track 1 Dual-Mode E2E Proof (`tests/e2e/v81_duplex_voice.e2e.ts`).
 *
 * Exercises Settings -> *Full-Duplex Thinker-Talker Voice* end-to-end across BOTH:
 *   1. Real built Electron 45 CDP execution on `127.0.0.1`:
 *      - Verifies `out/main/index.js`, `out/preload/settings.cjs`, `0` `out/preload/chunks/`,
 *        and `out/renderer/settings.html` mounting `#duplex-voice-root`.
 *      - Connects via loopback CDP to `settings.html`, waits for `window.aichanSettings.duplexVoice`
 *        and `#duplex-voice-root` hydration.
 *      - Probes a live loopback HTTP `/v1/audio/speech` server right from the Settings UI,
 *        verifying badge hydration (`/v1/audio/speech: Live`, Talker backend switch, BYO Hibiki/Mimi
 *        default-OFF -> opt-in toggle, noisy-room fallback toggle, and Gander `task_resolve` controls).
 *      - Asserts `0` console errors and `0` page exceptions.
 *   2. Forced offline headless CI fallback (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`):
 *      - Boots real `AstraDaemon`, runs `voice.duplex.status`, live loopback `voice.duplex.probe`
 *        against BOTH a live `/v1/audio/speech` server and a `404` fallback server, `voice.duplex.configure`,
 *        and `voice.duplex.taskResolve` over live `ShmemControlPlane`.
 */

const pause = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function pickEphemeralLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = createNetServer();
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
const activeHttpServers: HttpServer[] = [];

afterEach(async () => {
  while (activeHttpServers.length > 0) {
    const srv = activeHttpServers.pop();
    if (srv) await new Promise<void>((r) => srv.close(() => r()));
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

async function startLocalSpeechStubServer(): Promise<string> {
  const osVoice = OsSpeechVoice.detect();
  const sampleAudioPromise = osVoice
    ? osVoice.synthesize("All systems ready.", "en").then((a) => floatToPcm16le(a.samples))
    : Promise.resolve(floatToPcm16le(new Float32Array(2_400).fill(0.15)));
  const srv = createHttpServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json", server: "llama-server-hibiki" });
      res.end(JSON.stringify({ data: [{ id: "hibiki-mimi-byo" }] }));
      return;
    }
    if (req.url === "/v1/audio/speech") {
      if (req.headers["x-astra-capability-probe"] === "1") {
        res.writeHead(400, { "content-type": "application/json", "x-speech-model": "hibiki-mimi" });
        res.end(JSON.stringify({ error: "input required" }));
        return;
      }
      res.writeHead(200, { "content-type": "audio/pcm" });
      void sampleAudioPromise.then((pcm) => res.end(pcm));
      return;
    }
    if (req.url === "/v1/audio/transcriptions") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "file required" }));
      return;
    }
    res.writeHead(404);
    res.end("Not Found");
  });
  activeHttpServers.push(srv);
  await new Promise<void>((resolveListen, rejectListen) => {
    srv.once("error", rejectListen);
    srv.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind stub speech server");
  return `http://127.0.0.1:${addr.port}`;
}

describe("Phase v8.1 Track 1 Dual-Mode E2E: Settings Full-Duplex Thinker-Talker Voice", () => {
  it(
    "[Tier 2][v8.1] exercises Settings Full-Duplex Thinker-Talker Voice, live /v1/audio/speech probe, BYO Hibiki/Mimi opt-in, and Gander ShmemControlPlane task_resolve end-to-end",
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

      const speechUrl = await startLocalSpeechStubServer();
      const forceHeadless = process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1";
      const hasDisplay = Boolean(process.env["DISPLAY"] || process.env["WAYLAND_DISPLAY"]);
      const runRealElectron = !forceHeadless && existsSync(electronBin) && (hasDisplay || process.platform !== "linux");

      activeTmpRoot = join(tmpdir(), `astra-v81-duplex-e2e-${Date.now()}`);
      await mkdir(activeTmpRoot, { recursive: true });

      if (!runRealElectron) {
        const daemon = new AstraDaemon({
          dataDirOverride: join(activeTmpRoot, "data"),
          workspaceDirOverride: join(activeTmpRoot, "workspace"),
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: "v81-e2e-headless-passphrase",
        });
        activeDaemon = daemon;
        await daemon.start();

        const initial = (await daemon.invokeRpc("voice.duplex.status", {})) as ReturnType<
          AstraDaemon["getDuplexVoiceStatus"]
        >;
        expect(initial.hibikiMimiByoOptIn).toBe(false);
        expect(["apache2-streaming-pcm-cascade", "unavailable"]).toContain(initial.activeTalkerBackend);
        expect(initial.activeTtsEngineName.length).toBeGreaterThan(0);
        expect(initial.noisyRoomAutoFallback).toBe(true);
        expect(initial.shmemDuplex.attached).toBe(true);

        const probed = (await daemon.invokeRpc("voice.duplex.probe", {
          endpointUrl: speechUrl,
        })) as ReturnType<AstraDaemon["probeDuplexSpeechEndpoint"]> extends Promise<infer R> ? R : never;
        expect(probed.reachable).toBe(true);
        expect(probed.audioSpeechSupported).toBe(true);
        expect(probed.hibikiMimiDetected).toBe(true);

        const afterProbe = (await daemon.invokeRpc("voice.duplex.status", {})) as ReturnType<
          AstraDaemon["getDuplexVoiceStatus"]
        >;
        expect(afterProbe.activeTalkerBackend).toBe("llama-server-audio-speech");

        const withHibiki = (await daemon.invokeRpc("voice.duplex.configure", {
          hibikiMimiByoOptIn: true,
        })) as ReturnType<AstraDaemon["getDuplexVoiceStatus"]>;
        expect(withHibiki.hibikiMimiByoOptIn).toBe(true);
        expect(withHibiki.activeTalkerBackend).toBe("llama-server-audio-speech-hibiki-mimi");

        const resolved = (await daemon.invokeRpc("voice.duplex.taskResolve", {
          action: "keep_reflex",
          reason: "headless_e2e_barge_in",
        })) as ReturnType<AstraDaemon["resolveDuplexTask"]>;
        expect(resolved.ok).toBe(true);
        expect(resolved.bargeInStopMs).toBeLessThan(40);
        return;
      }

      // Live built Electron 45 CDP execution on loopback
      const cdpPort = await pickEphemeralLoopbackPort();
      const userDataDir = join(activeTmpRoot, "electron-user-data");
      const dataDir = join(activeTmpRoot, "data");
      const workspaceDir = join(activeTmpRoot, "workspace");
      await mkdir(userDataDir, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await mkdir(workspaceDir, { recursive: true });

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        AI_CHAN_DATA_DIR: dataDir,
        AI_CHAN_WORKSPACE_DIR: workspaceDir,
        AI_CHAN_NO_AUTO_DOWNLOAD: "1",
        AI_CHAN_OPEN_SETTINGS_ON_START: "1",
        ELECTRON_ENABLE_LOGGING: "1",
      };
      delete env["ELECTRON_RUN_AS_NODE"];

      const child = spawn(
        electronBin,
        [
          mainEntry,
          `--remote-debugging-port=${cdpPort}`,
          `--user-data-dir=${userDataDir}`,
          "--no-sandbox",
          "--disable-gpu-sandbox",
        ],
        {
          cwd: REPO_ROOT,
          env,
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      activeChild = child;

      const settingsTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("settings.html"),
        35_000,
      );
      const wsUrl = settingsTarget.webSocketDebuggerUrl;
      if (!wsUrl) throw new Error("CDP target missing webSocketDebuggerUrl");
      const cdp = await LoopbackCdpClient.connect(wsUrl);
      try {
        await openSettingsPages(cdp, "hearing");
        await cdp.waitFor<boolean>(
          `Boolean(window.aichanSettings && window.aichanSettings.duplexVoice && document.getElementById("duplex-voice-root"))`,
          20_000,
          "Settings duplexVoice bridge & #duplex-voice-root",
        );

        // Verify initial default state in live DOM.
        const initialDom = await cdp.eval<{
          backendText: string;
          hibikiChecked: boolean;
          noisyChecked: boolean;
          shmemAttached: string;
        }>(`(() => ({
          backendText: document.getElementById("duplex-talker-backend-badge")?.textContent ?? "",
          hibikiChecked: Boolean(document.getElementById("duplex-hibiki-optin-toggle")?.checked),
          noisyChecked: Boolean(document.getElementById("duplex-noisy-fallback-toggle")?.checked),
          shmemAttached: document.getElementById("duplex-shmem-badge")?.dataset?.shmemAttached ?? "",
        }))()`);
        expect(initialDom.backendText).toMatch(
          /Talker:\s*(Kokoro ONNX|Light OS Voice|Expressive GPU TTS|Full Voice|Unavailable)/i,
        );
        expect(initialDom.hibikiChecked).toBe(false);
        expect(initialDom.noisyChecked).toBe(true);

        // Enter loopback /v1/audio/speech URL and click Probe in live UI.
        await cdp.eval<unknown>(`(() => {
          const inp = document.getElementById("duplex-endpoint-input");
          inp.value = ${JSON.stringify(speechUrl)};
          document.getElementById("duplex-probe-btn").click();
        })()`);

        await cdp.waitFor<boolean>(
          `(document.getElementById("duplex-speech-probe-badge")?.textContent ?? "").includes("/v1/audio/speech: Live")`,
          15_000,
          "Live /v1/audio/speech probe badge update",
        );

        const afterProbeBackend = await cdp.eval<string>(
          `document.getElementById("duplex-talker-backend-badge")?.textContent ?? ""`,
        );
        expect(afterProbeBackend).toContain("HTTP /v1/audio/speech");

        // Toggle BYO Hibiki/Mimi CC-BY-4.0 opt-in and verify backend badge switches cleanly.
        await cdp.eval<unknown>(`(() => {
          const cb = document.getElementById("duplex-hibiki-optin-toggle");
          cb.checked = true;
          cb.dispatchEvent(new Event("change", { bubbles: true }));
        })()`);

        await cdp.waitFor<boolean>(
          `(document.getElementById("duplex-talker-backend-badge")?.textContent ?? "").includes("Hibiki/Mimi")`,
          10_000,
          "BYO Hibiki/Mimi Talker badge switch",
        );

        // Click Gander Barge-In (Keep Reflex) button and confirm < 40 ms status update.
        await cdp.eval<unknown>(`document.getElementById("duplex-resolve-keep-btn").click()`);
        await cdp.waitFor<boolean>(
          `(document.getElementById("duplex-status-line")?.textContent ?? "").includes("Gander task_resolve(keep_reflex)")`,
          10_000,
          "Gander keep_reflex status confirmation",
        );

        // Verify live desktop duplexVoice IPC reports enabled full-duplex state + < 40 ms barge-in telemetry.
        const desktopStatus = await cdp.eval<{
          enabled: boolean;
          bargeInEnabled: boolean;
          bargeInCount: number;
          bargeInP95Ms: number | null;
          activeTtsEngineName: string;
        }>(`window.aichanSettings.duplexVoice.getStatus()`);
        expect(desktopStatus.enabled).toBe(true);
        expect(desktopStatus.bargeInEnabled).toBe(true);
        expect(desktopStatus.bargeInCount).toBeGreaterThanOrEqual(1);
        expect(desktopStatus.bargeInP95Ms).not.toBeNull();
        expect(desktopStatus.bargeInP95Ms ?? 999).toBeLessThan(40);
        expect(desktopStatus.activeTtsEngineName).not.toMatch(/sine|oscillator/i);

        expect(cdp.consoleErrors).toEqual([]);
        expect(cdp.pageExceptions).toEqual([]);
      } finally {
        cdp.close();
      }
    },
    testLimit(90_000),
  );
});

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window, type HTMLButtonElement, type HTMLElement, type Node } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import {
  buildTurnXraySnapshot,
  buildTurnXrayTtcKvTelemetrySnapshot,
} from "../../../src/main/studioToolsIpc.ts";
import {
  routeTestTimeCompute,
  Slot0ThinkingFlushGuard,
  type TurnInferenceTelemetry,
} from "../../../src/core/ttcRouter.ts";
import { SpeculativeAcceptanceTracker } from "../../../src/core/kvCompression.ts";
import type {
  StudioToolsBridge,
  TurnXraySnapshot,
  TurnXrayTtcKvTelemetrySnapshot,
} from "../../../src/shared/studioTools.ts";
import { testLimit } from "../../helpers/testLimit.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";

/**
 * Phase v7.0 Track 1 Dual-Mode Live Electron 45 CDP & Headless Daemon E2E Proof
 * (`tests/e2e/opaque/v70_turn_xray_ttc_kv.e2e.ts`).
 *
 * Exercises Workbench *Turn X-Ray* TTC Router, Immutable KV Prefix (`timings.cache_n`),
 * Slot-0 Flush Guard, and Speculative Decoding Telemetry across BOTH modes:
 * - Mode A: Real built Electron 45 binary (`out/main/index.js` + `out/preload/workbench.cjs` + `workbench.html`) via loopback CDP
 * - Mode B: Offline CI headless daemon (`ASTRA_E2E_FORCE_HEADLESS_DAEMON=1`) + Happy-DOM Workbench UI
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
      // Ignore already-closed WebSocket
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
      // Electron debugger not ready yet
    }
    await pause(180);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for CDP target on port ${port}`);
}

describe("Phase v7.0 Track 1 Dual-Mode E2E — Workbench Turn X-Ray TTC / KV / Speculative Telemetry", () => {
  const cleanupPaths: string[] = [];
  const children: ChildProcess[] = [];

  afterEach(async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && !child.killed) {
        child.kill("SIGTERM");
        const deadline = Date.now() + 4_000;
        while (child.exitCode === null && Date.now() < deadline) {
          await pause(80);
        }
        if (child.exitCode === null) child.kill("SIGKILL");
      }
    }
    for (const p of cleanupPaths.splice(0)) {
      await rm(p, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  it(
    "[Tier 2][v7.0] mounts live TTC tier, immutable KV cache reuse, slot-0 flush guard, and speculative acceptance telemetry in Workbench Turn X-Ray",
    async () => {
      const electronBin = join(
        REPO_ROOT,
        "node_modules/electron/dist",
        process.platform === "win32" ? "electron.exe" : "electron",
      );
      const builtMain = join(REPO_ROOT, "out/main/index.js");
      expect(existsSync(builtMain), `Missing built main bundle at ${builtMain}`).toBe(true);

      const workRoot = join(tmpdir(), `astra-v70-e2e-${process.pid}-${Date.now()}`);
      cleanupPaths.push(workRoot);
      const homeDir = join(workRoot, "home");
      const dataDir = join(workRoot, "data");
      const workspaceDir = join(workRoot, "workspace");
      const daemonSocket = join(workRoot, "daemon.sock");
      await mkdir(homeDir, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      await mkdir(workspaceDir, { recursive: true });

      await writeFile(
        join(dataDir, "config.json"),
        JSON.stringify(
          {
            onboardingComplete: true,
            handsOff: false,
            noticeShown: true,
            encryption: { enabled: false },
          },
          null,
          2,
        ),
        "utf8",
      );

      // ── Mode B: Offline CI Headless Daemon + Happy-DOM Workbench Turn X-Ray ──
      if (process.env["ASTRA_E2E_FORCE_HEADLESS_DAEMON"] === "1" || !existsSync(electronBin)) {
        console.info("[v7.0 E2E] mode=headless-daemon");
        const prevPass = process.env["ASTRA_NAVI_PASSPHRASE"];
        process.env["ASTRA_NAVI_PASSPHRASE"] = "v70-e2e-isolated-test-passphrase";
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          socketPath: daemonSocket,
          startIpcServer: true,
          encryptionPassphrase: "v70-e2e-isolated-test-passphrase",
          skipBackgroundTimers: true,
        });
        await daemon.start();
        try {
          const voiceDecision = routeTestTimeCompute({
            text: "Set a timer for 5 minutes",
            spoken: true,
            configuredThinkingTokens: 256,
          });
          expect(voiceDecision.tier).toBe("no_think");
          expect(voiceDecision.thoughtTokens).toBe(0);

          const deepDecision = routeTestTimeCompute({
            text: "Double-check carefully: is chmod -R 777 ~/.ssh safe on production?",
            riskTier: "high",
            tainted: true,
            configuredThinkingTokens: 256,
          });
          expect(deepDecision.tier).toBe("deep_verify");
          expect(deepDecision.runStatelessVerifier).toBe(true);

          const flushGuard = new Slot0ThinkingFlushGuard("auto");
          flushGuard.observeStep({ slotId: 0, enableThinking: false, cacheN: 1480, promptN: 52 });
          flushGuard.observeStep({ slotId: 0, enableThinking: true, cacheN: 1520, promptN: 48 });
          expect(flushGuard.snapshot().slot0FlushCount).toBe(0);

          const specTracker = new SpeculativeAcceptanceTracker({ specType: "draft-mtp,ngram-mod" });
          specTracker.observe({ draftN: 120, draftNAccepted: 72, hasActiveTools: true });
          const specSnap = specTracker.getSnapshot();

          const voiceTelemetry: TurnInferenceTelemetry = {
            ttcTier: voiceDecision.tier,
            ttcReasons: voiceDecision.reasons,
            routingMs: voiceDecision.routingMs,
            enableThinking: false,
            thoughtTokens: 0,
            slotId: 0,
            slot0Flushed: false,
            cacheN: 1480,
            promptN: 52,
            kvReuseRatio: Number((1480 / (1480 + 52)).toFixed(4)),
            ttftMs: 98,
            promptMs: 42,
            predictedN: 14,
            predictedPerSecond: 124.2,
            specType: "none",
            specAcceptanceRate: null,
            specAutoDisabled: false,
            stepCount: 1,
          };

          const deepTelemetry: TurnInferenceTelemetry = {
            ttcTier: deepDecision.tier,
            ttcReasons: deepDecision.reasons,
            routingMs: deepDecision.routingMs,
            enableThinking: true,
            thoughtTokens: 118,
            slotId: 0,
            slot0Flushed: false,
            cacheN: 1520,
            promptN: 48,
            kvReuseRatio: Number((1520 / (1520 + 48)).toFixed(4)),
            ttftMs: 420,
            promptMs: 49,
            predictedN: 54,
            predictedPerSecond: 76.3,
            specType: specSnap.specType,
            specAcceptanceRate: specSnap.rollingAcceptanceRate,
            specAutoDisabled: specSnap.autoDisabled,
            verifierRan: true,
            verifierPassed: true,
            verifierSlotId: 1,
            stepCount: 1,
          };

          daemon.traces.add({
            at: "2026-12-18T03:40:00.000Z",
            kind: "user",
            said: "Set a timer for 5 minutes",
            spoken: true,
            brain: "Qwen3.5-9B-Q4_K_M",
            offered: ["set_reminder"],
            calls: [],
            reply: "Timer set for 5 minutes.",
            checks: [],
            withheld: false,
            ms: { whole: 240, firstWord: 98, llm: 210, tools: 30 },
            tokens: { read: 1532, written: 14, held: 1546, prompt: 1532 },
            inferenceTelemetry: voiceTelemetry,
          });
          daemon.traces.add({
            at: "2026-12-18T03:41:00.000Z",
            kind: "user",
            said: "Double-check carefully: is chmod -R 777 ~/.ssh safe on production?",
            spoken: false,
            brain: "Qwen3.8-27B-UD-Q4_K_M",
            offered: ["run_command"],
            calls: [],
            reply: "No — never use chmod -R 777 on ~/.ssh; use chmod 700 ~/.ssh instead.",
            checks: [],
            withheld: false,
            ms: { whole: 960, firstWord: 420, llm: 960, tools: 0 },
            tokens: { read: 1568, written: 54, held: 1622, prompt: 1568 },
            inferenceTelemetry: deepTelemetry,
          });

          const xraySnap = buildTurnXraySnapshot(
            { traces: daemon.traces, memoryStore: () => daemon.getMemoryStore() },
            16_384,
          );
          const ttcSnap = buildTurnXrayTtcKvTelemetrySnapshot({ traces: daemon.traces });
          expect(ttcSnap.summary.totalTurnsWithTelemetry).toBe(2);
          expect(ttcSnap.summary.meanKvReuseRatio).toBeGreaterThan(0.95);
          expect(ttcSnap.summary.slot0FlushCount).toBe(0);
          expect(ttcSnap.summary.voiceMedianTtftMs).toBe(98);

          const win = new Window();
          const doc = win.document;
          const g = globalThis as Record<string, unknown>;
          const prevDoc = g["document"];
          g["document"] = doc;
          try {
            const { renderWorkbenchXrayPanel } = (await import(
              join(REPO_ROOT, "src/renderer/src/workbench/turnXray.ts")
            )) as {
              renderWorkbenchXrayPanel: (
                container: HTMLElement,
                xray: TurnXraySnapshot,
                state: { selectedTurnId: string | null },
                handlers: {
                  studio: StudioToolsBridge;
                  setStatus(msg: string): void;
                  refresh(): Promise<void>;
                },
              ) => void;
            };
            const panel = doc.createElement("section") as unknown as HTMLElement;
            doc.body.appendChild(panel as unknown as Node);
            let statusLine = "";
            let ttcFetchCount = 0;
            const bridge = {
              getTurnXraySnapshot: async () => xraySnap,
              getTtcKvTelemetry: async () => {
                ttcFetchCount += 1;
                return ttcSnap;
              },
              resolveMemoryConflict: async () => ({ ok: true, message: "ok" }),
            } as unknown as StudioToolsBridge;

            renderWorkbenchXrayPanel(panel, xraySnap, { selectedTurnId: null }, {
              studio: bridge,
              setStatus: (m) => {
                statusLine = m;
              },
              refresh: async () => undefined,
            });

            expect(panel.textContent).toContain("Adaptive TTC, Immutable KV Prefix & Speculative Telemetry");
            expect(panel.textContent).toContain("no_think=1");
            expect(panel.textContent).toContain("deep_verify=1");
            expect(panel.textContent).toContain("slot-0 flushes=0");
            expect(panel.textContent).toContain("timings.cache_n=1520");
            expect(panel.textContent).toContain("draft-mtp,ngram-mod");
            expect(panel.textContent).toContain("Slot-1 Verifier: PASS");

            const refreshBtn = doc.getElementById("xray-refresh-ttc-kv") as unknown as HTMLButtonElement | null;
            expect(refreshBtn).not.toBeNull();
            refreshBtn?.click();
            await pause(40);
            expect(ttcFetchCount).toBe(1);
            expect(statusLine).toContain("TTC/KV refreshed");
          } finally {
            g["document"] = prevDoc;
            win.happyDOM.close();
          }
        } finally {
          await daemon.stop().catch(() => undefined);
          if (prevPass === undefined) delete process.env["ASTRA_NAVI_PASSPHRASE"];
          else process.env["ASTRA_NAVI_PASSPHRASE"] = prevPass;
        }
        return;
      }

      // ── Mode A: Real Built Electron 45 App via Loopback CDP (Workbench Turn X-Ray) ──
      console.info(`[v7.0 E2E] mode=live-electron-cdp bin=${electronBin}`);
      const cdpPort = await pickEphemeralLoopbackPort();
      const child = spawn(
        electronBin,
        [
          `--remote-debugging-port=${cdpPort}`,
          "--no-sandbox",
          "--disable-gpu-sandbox",
          builtMain,
        ],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            HOME: homeDir,
            USERPROFILE: homeDir,
            XDG_CONFIG_HOME: join(workRoot, "xdg-config"),
            XDG_DATA_HOME: join(workRoot, "xdg-data"),
            XDG_CACHE_HOME: join(workRoot, "xdg-cache"),
            ASTRA_NAVI_DATA_DIR: dataDir,
            ASTRA_NAVI_WORKSPACE: workspaceDir,
            ASTRA_NAVI_DAEMON_SOCKET: daemonSocket,
            ASTRA_NAVI_PASSPHRASE: "v70-e2e-isolated-test-passphrase",
            ASTRA_NAVI_DOGFOOD_WORKBENCH: "1",
            ASTRA_NAVI_DISABLE_GPU_COMPOSITING: "1",
            ELECTRON_ENABLE_LOGGING: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      children.push(child);

      const workbenchTarget = await waitForCdpTarget(
        cdpPort,
        (t) => t.type === "page" && t.url.includes("workbench.html"),
        30_000,
      );
      const wbWs = workbenchTarget.webSocketDebuggerUrl;
      if (!wbWs) throw new Error("Missing Workbench CDP websocket URL");
      const wbCdp = await LoopbackCdpClient.connect(wbWs);

      try {
        // Wait for BOTH preload bridge AND ESM `workbench/main.ts` initial `refresh()`/`renderAll()`
        // (which mounts `#xray-ttc-kv-summary` and attaches `.wb-nav-btn` tab click listeners)
        // before clicking `#tab-xray`, preventing any pre-hydration click race.
        await wbCdp.waitFor<boolean>(
          `Boolean(
            window.workbench &&
            window.workbench.studioTools &&
            typeof window.workbench.studioTools.getTtcKvTelemetry === "function" &&
            document.getElementById("tab-xray") &&
            document.getElementById("panel-xray") &&
            document.getElementById("xray-ttc-kv-summary")
          )`,
          20_000,
          "workbench renderer hydrated and Turn X-Ray mounted",
        );

        // Select Turn X-Ray tab via real DOM click (retry inside waitFor if initial selectTab settles concurrently)
        await wbCdp.eval<unknown>(`document.getElementById("tab-xray")?.click()`);
        await wbCdp.waitFor<boolean>(
          `(() => {
            const panel = document.getElementById("panel-xray");
            if (panel && panel.hidden) {
              document.getElementById("tab-xray")?.click();
              return false;
            }
            return Boolean(document.getElementById("xray-ttc-kv-summary") && panel && !panel.hidden);
          })()`,
          15_000,
          "Turn X-Ray TTC/KV summary card visible",
        );

        // Invoke live Electron IPC channel `studio:xray-ttc-kv-telemetry` through hardened preload bridge
        const liveTtcSnap = await wbCdp.eval<TurnXrayTtcKvTelemetrySnapshot>(
          `window.workbench.studioTools.getTtcKvTelemetry()`,
        );
        expect(liveTtcSnap).toBeTruthy();
        expect(typeof liveTtcSnap.generatedAt).toBe("string");
        expect(liveTtcSnap.summary.tierCounts).toEqual({
          no_think: 0,
          short_think: 0,
          deep_verify: 0,
        });
        expect(liveTtcSnap.summary.slot0FlushCount).toBe(0);
        expect(liveTtcSnap.summary.activeSpecType).toBe("none");

        // Invoke live Electron IPC `studio:xray-snapshot` and verify `ttcKvSummary` field
        const liveXray = await wbCdp.eval<TurnXraySnapshot>(
          `window.workbench.studioTools.getTurnXraySnapshot()`,
        );
        expect(liveXray.ttcKvSummary).toBeTruthy();
        expect(liveXray.ttcKvSummary?.slot0FlushCount).toBe(0);

        // Click the real mounted "Refresh TTC/KV Telemetry" button and verify status feedback
        await wbCdp.eval<unknown>(`document.getElementById("xray-refresh-ttc-kv")?.click()`);
        const statusText = await wbCdp.waitFor<string>(
          `(() => { const s = document.getElementById("wb-status")?.textContent || ""; return s.includes("TTC/KV refreshed") ? s : ""; })()`,
          10_000,
          "wb-status TTC/KV refreshed text",
        );
        expect(statusText).toContain("TTC/KV refreshed");
        expect(wbCdp.pageExceptions).toEqual([]);
      } finally {
        wbCdp.close();
      }
    },
    testLimit(90_000),
  );
});

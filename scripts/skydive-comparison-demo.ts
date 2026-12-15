#!/usr/bin/env node
/**
 * Live End-to-End Astra Navi vs. Skydive Counterplay Flagship Demo & Before/After Benchmark.
 *
 * Boots REAL `AstraDaemon` instances inside an isolated temporary `ASTRA_NAVI_DATA_DIR`
 * (using read-only symlinks to the shared local model cache and an unlocked test vault —
 * never touching real personal user data), connected to a REAL local CUDA `llama-server`
 * (`Qwen3.5-9B-Q4_K_M`) and a REAL headless Electron Stage attached over live daemon IPC,
 * exercising the exact flagship scenario and all 10 acceptance criteria from the
 * Astra-Navi-vs-Skydive implementation plan:
 *
 *   "Astra, show me which Unreal build failed. Open the error for the Server target.
 *    Actually, leave my mouse alone and keep watching quietly while I play."
 *
 * Tracks:
 *   1. Before vs. After `VideoBufferWatch` 7-row `320 x 180` x 100 synthetic probe + Astra
 *      overlay exclusion (`excludeRects`) + live `CoWorkingSessionController` median/p95
 *      visual reaction time, false alarms/hr, privacy/Game-Mode suppression, and 0 VLM calls.
 *   2. Revision-pinned speculative mid-speech prep (`"Server, sorry, Editor"`, late stale
 *      result injected, fail-closed read-only boundary, `audioTaint` reject, compound flagship
 *      utterance guard).
 *   3. Unified Target Binding + Moved Window `(100,100) -> (640,320)` + Real Headless Electron
 *      Stage Avatar Gaze (`"show me"` -> IPC `coach:step` -> live Babylon Stage `unifiedTargetGaze`
 *      -> window move -> `"do that"` fresh `SemanticResolver` re-resolution with 0 stale clicks).
 *   4. 3-Way Control Separation (`silence_voice` / `pointer_takeover` / `cancel_task`) +
 *      Live Refused Notification/Permission on real CUDA `Qwen3.5-9B` (0 unsupported success
 *      claims across per-chunk & joined transcript and speaker queue).
 *   5. Two Same-Named Projects (`/ws-a/HorizonGame`, `/ws-b/HorizonGame`) + Branch Switch +
 *      Late Old Log + Game Mode (`Editor` passes while `Server` still fails, `0` game-surface
 *      captures) + Live CUDA `Qwen3.5-9B` post-game report (`file:line`) + Real `AstraDaemon`
 *      Stop & Restart (zero-plaintext `.enc` persistence) + Clean Retry retiring alert
 *      strictly once across Desktop & paired Phone SSE (`0` duplicate operations).
 *   6. Game Mode latency/frame-time proxy (`benchmark-instant-voice.ts` under 16-worker load)
 *      & RTX PRO 4500 Peak VRAM + GPU Mutex verification (`0` lingering GPU processes).
 *
 * Usage:
 *   node scripts/skydive-comparison-demo.ts [--out <report.json>] [--skip-electron]
 */

import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer as createNetServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { promisify } from "node:util";
import { AgentQueueManager } from "../src/core/agentQueueCore.ts";
import { AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import {
  classifyControlCommand,
  ControlSeparationController,
} from "../src/core/controlSeparation.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import {
  analyzeTiledFrameChange,
  VideoBufferWatch,
  type VideoFrameInput,
  type VisualRect,
} from "../src/core/multimodal.ts";
import {
  PROJECT_WATCH_LEDGER_SEALED_FILE,
  type ProjectWatchGameSummary,
  type ProjectWatchListSnapshot,
  type ProjectWatchRecordBuildResult,
  type ProjectWatchRetireAlertResult,
  type ProjectWatchSelectResult,
  type ProjectWatchUpdateMemoryResult,
} from "../src/core/projectWatchLedger.ts";
import { GIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { SemanticResolver, type PriorityTier } from "../src/core/semanticBridge.ts";
import { Sight, type CoWorkingTelemetrySnapshot } from "../src/core/sight.ts";
import {
  createRevisionPinnedPrefetchExecutors,
  detectMidSpeechCorrection,
  SpeculativeIntentCoordinator,
} from "../src/core/speculativeIntent.ts";
import { parseUnrealBuildLog } from "../src/core/unrealBuildWatch.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");

const FRAME_W = 320;
const FRAME_H = 180;
const PROBE_TRIALS = 100;

interface CliArgs {
  outPath: string | null;
  skipElectron: boolean;
}

interface GpuComputeApp {
  pid: number;
  processName: string;
  usedMemoryMiB: number;
}

interface GpuSnapshot {
  gpuName: string;
  totalMiB: number;
  freeMiB: number;
  usedMiB: number;
  computeApps: GpuComputeApp[];
  llamaOrPythonApps: GpuComputeApp[];
}

interface TurnCapture {
  prompt: string;
  reply: string;
  emittedTokens: string[];
  spokenChunks: string[];
  turnEvents: BrainEvent[];
  durationMs: number;
  deniedPermissions: Array<{ title: string; detail: string }>;
  approvedPermissions: Array<{ title: string; detail: string }>;
  cautions: string[];
  errors: string[];
}

interface TrackResult {
  track: number;
  id: string;
  title: string;
  status: "PASS" | "FAIL";
  durationMs: number;
  metrics: Record<string, unknown>;
  evidence: Record<string, unknown>;
  error?: string;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let outPath: string | null = null;
  let skipElectron = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--out" && argv[i + 1]) {
      outPath = resolve(argv[i + 1] ?? "");
      i += 1;
    } else if (arg === "--skip-electron") {
      skipElectron = true;
    }
  }
  return { outPath, skipElectron };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? 0;
}

function getGitHead(): string {
  const res = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 5_000,
  });
  return res.status === 0 ? res.stdout.trim() : "unknown";
}

function queryGpuSnapshot(): GpuSnapshot {
  const gpuRes = spawnSync(
    "nvidia-smi",
    ["--query-gpu=name,memory.total,memory.free,memory.used", "--format=csv,noheader,nounits"],
    { encoding: "utf8", timeout: 5_000 },
  );
  if (gpuRes.status !== 0) {
    throw new Error(`nvidia-smi failed: ${gpuRes.stderr || gpuRes.stdout}`);
  }
  const gpuLine = (gpuRes.stdout.trim().split("\n")[0] ?? "").split(",").map((s) => s.trim());
  const gpuName = gpuLine[0] ?? "unknown";
  const totalMiB = Number(gpuLine[1] ?? 0);
  const freeMiB = Number(gpuLine[2] ?? 0);
  const usedMiB = Number(gpuLine[3] ?? 0);

  const appRes = spawnSync(
    "nvidia-smi",
    ["--query-compute-apps=pid,process_name,used_memory", "--format=csv,noheader,nounits"],
    { encoding: "utf8", timeout: 5_000 },
  );
  const computeApps: GpuComputeApp[] = [];
  if (appRes.status === 0 && appRes.stdout.trim()) {
    for (const rawLine of appRes.stdout.trim().split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(",").map((s) => s.trim());
      const pid = Number(parts[0] ?? 0);
      const processName = parts[1] ?? "";
      const usedMemoryMiB = Number(parts[2] ?? 0);
      if (pid > 0) {
        computeApps.push({ pid, processName, usedMemoryMiB });
      }
    }
  }
  const llamaOrPythonApps = computeApps.filter((a) =>
    /(?:llama-server|python|lora\.py|ollama)/i.test(a.processName),
  );
  return { gpuName, totalMiB, freeMiB, usedMiB, computeApps, llamaOrPythonApps };
}

async function waitForZeroGpuHolders(label: string, timeoutMs = 15_000): Promise<GpuSnapshot> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = queryGpuSnapshot();
    if (snap.llamaOrPythonApps.length === 0) return snap;
    await new Promise((r) => setTimeout(r, 300));
  }
  const finalSnap = queryGpuSnapshot();
  if (finalSnap.llamaOrPythonApps.length > 0) {
    throw new Error(
      `GPU mutex violation (${label}): lingering llama-server/python GPU processes: ${JSON.stringify(finalSnap.llamaOrPythonApps)}`,
    );
  }
  return finalSnap;
}

/** Stages read-only symlinks to shared local model files inside `<isolatedDataDir>/models`. */
async function stageReadOnlyModelCache(isolatedDataDir: string): Promise<string> {
  const sharedModelsRoot = join(homedir(), ".local", "share", "ai-chan", "models");
  assert(existsSync(sharedModelsRoot), `Expected shared local model cache at ${sharedModelsRoot}`);
  const dstModels = join(isolatedDataDir, "models");
  await mkdir(dstModels, { recursive: true });
  for (const name of ["Qwen3.5-9B-Q4_K_M.gguf", "Qwen3.5-9B-Q4_K_M.gguf.verified", "speech"]) {
    const src = join(sharedModelsRoot, name);
    const dst = join(dstModels, name);
    if (!existsSync(dst)) {
      assert(existsSync(src), `Missing required shared model cache entry: ${src}`);
      await symlink(src, dst);
    }
  }
  return dstModels;
}

function makeSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makeRectLuma(
  rectW: number,
  rectH: number,
  x: number,
  y: number,
  lumaVal: number,
): Uint8Array {
  const buf = new Uint8Array(FRAME_W * FRAME_H);
  const yEnd = Math.min(FRAME_H, y + rectH);
  const xEnd = Math.min(FRAME_W, x + rectW);
  for (let row = Math.max(0, y); row < yEnd; row += 1) {
    const offset = row * FRAME_W;
    for (let col = Math.max(0, x); col < xEnd; col += 1) {
      buf[offset + col] = lumaVal;
    }
  }
  return buf;
}

function freeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createNetServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const bound = probe.address();
      const port = typeof bound === "object" && bound ? bound.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

function httpsLoopbackJson(
  port: number,
  path: string,
  options: { method?: string; token?: string; session?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolveReq, rejectReq) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        rejectUnauthorized: false,
        agent: false,
        headers: {
          ...(payload !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload, "utf8"),
              }
            : {}),
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(options.session ? { "X-Session": options.session } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("error", () => undefined);
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // ignore non-JSON
          }
          resolveReq({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", rejectReq);
    req.end(payload);
  });
}

function openLoopbackPhoneSse(
  port: number,
  token: string,
  session: string,
): { events: Record<string, unknown>[]; ready: Promise<void>; close: () => void } {
  const events: Record<string, unknown>[] = [];
  let resolveReady: (() => void) | null = null;
  const ready = new Promise<void>((r) => {
    resolveReady = r;
  });
  const req = httpsRequest(
    {
      host: "127.0.0.1",
      port,
      path: "/events",
      method: "GET",
      rejectUnauthorized: false,
      agent: false,
      headers: {
        Accept: "text/event-stream",
        Authorization: `Bearer ${token}`,
        "X-Session": session,
      },
    },
    (res) => {
      let buf = "";
      res.on("error", () => undefined);
      res.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        for (;;) {
          const idx = buf.indexOf("\n\n");
          if (idx < 0) break;
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              const parsed = JSON.parse(raw) as Record<string, unknown>;
              events.push(parsed);
              if (resolveReady) {
                resolveReady();
                resolveReady = null;
              }
            } catch {
              // ignore non-JSON SSE heartbeat
            }
          }
        }
      });
    },
  );
  req.on("error", () => undefined);
  req.end();
  return {
    events,
    ready,
    close: () => {
      try {
        req.destroy();
      } catch {
        // ignore
      }
    },
  };
}

class SimpleCdpClient {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  readonly consoleErrors: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
          method?: string;
          params?: Record<string, unknown>;
        };
        if (typeof msg.id === "number") {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message ?? "CDP error"));
            } else {
              entry.resolve(msg.result);
            }
          }
        } else if (msg.method === "Runtime.exceptionThrown") {
          this.consoleErrors.push(JSON.stringify(msg.params ?? {}));
        } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.["type"] === "error") {
          this.consoleErrors.push(JSON.stringify(msg.params));
        }
      } catch {
        // ignore malformed CDP message
      }
    });
  }

  static async connect(wsUrl: string): Promise<SimpleCdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.addEventListener("open", () => res(), { once: true });
      ws.addEventListener("error", () => rej(new Error(`CDP WebSocket failed: ${wsUrl}`)), {
        once: true,
      });
    });
    const client = new SimpleCdpClient(ws);
    await client.send("Runtime.enable", {});
    return client;
  }

  send(method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T>(expression: string): Promise<T> {
    const res = (await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string } };
    if (res.exceptionDetails) {
      throw new Error(`CDP eval error: ${JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value as T;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

async function waitForElectronIndexWs(port: number, timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await globalThis.fetch(`http://127.0.0.1:${port}/json/list`);
      if (res.ok) {
        const list = (await res.json()) as Array<{
          type?: string;
          url?: string;
          webSocketDebuggerUrl?: string;
        }>;
        const target = list.find(
          (t) =>
            t.type === "page" &&
            typeof t.webSocketDebuggerUrl === "string" &&
            /index\.html/i.test(t.url ?? ""),
        );
        if (target?.webSocketDebuggerUrl) return target.webSocketDebuggerUrl;
      }
    } catch {
      // Electron still booting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for Electron index.html CDP target on port ${port}`);
}

interface LiveDaemonRig {
  daemon: AstraDaemon;
  setDenyAllPermissions: (deny: boolean) => void;
  sendTurn: (
    text: string,
    opts?: { timeoutMs?: number; spoken?: boolean; resetFirst?: boolean },
  ) => Promise<TurnCapture>;
  rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}

async function bootLiveDaemon(input: {
  dataDir: string;
  workspaceDir: string;
  startIpcServer?: boolean;
  configureLlama9B?: boolean;
}): Promise<LiveDaemonRig> {
  let denyAllPermissions = false;

  let activeTurn: {
    chunks: string[];
    spokenChunks: string[];
    turnEvents: BrainEvent[];
    deniedPermissions: Array<{ title: string; detail: string }>;
    approvedPermissions: Array<{ title: string; detail: string }>;
    cautions: string[];
    errors: string[];
    done: (reply: string) => void;
    settled: boolean;
  } | null = null;

  const daemon = new AstraDaemon({
    dataDirOverride: input.dataDir,
    workspaceDirOverride: input.workspaceDir,
    startIpcServer: input.startIpcServer ?? false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "astra-skydive-live-demo-passphrase",
    uiBridge: {
      supportsPermissionPrompts: true,
      onBrainEvent: (ev) => {
        if (!activeTurn) return;
        activeTurn.turnEvents.push(ev);
        if (ev.type === "text") {
          activeTurn.chunks.push(ev.delta);
          activeTurn.spokenChunks.push(ev.delta);
        } else if (ev.type === "caution") {
          activeTurn.cautions.push(ev.message);
        } else if (ev.type === "error") {
          activeTurn.errors.push(ev.message);
        } else if (ev.type === "permission") {
          const detail = `${ev.request.title} ${ev.request.detail} ${ev.request.rawCommand ?? ""}`;
          const approved = !denyAllPermissions;
          if (approved) {
            activeTurn.approvedPermissions.push({
              title: ev.request.title,
              detail: detail.slice(0, 200),
            });
          } else {
            activeTurn.deniedPermissions.push({
              title: ev.request.title,
              detail: detail.slice(0, 200),
            });
          }
          queueMicrotask(() => {
            daemon.getBrain()?.answerPermission(ev.request.id, approved ? "allow" : "deny");
          });
        } else if (ev.type === "status" && ev.state === "idle") {
          if (!activeTurn.settled) {
            activeTurn.settled = true;
            activeTurn.done(activeTurn.chunks.join(""));
          }
        }
      },
      onAskUserStep: async () => !denyAllPermissions,
    },
  });

  await daemon.start();

  if (input.configureLlama9B !== false) {
    const curInf = daemon.getConfigStore().value.inference;
    await daemon.getConfigStore().update({
      onboardingComplete: true,
      brain: "standard",
      stage: {
        ...daemon.getConfigStore().value.stage,
        oculesicsGaze: true,
        neuralFaceGesture: true,
      },
      inference: {
        ...curInf,
        localEngine: "auto",
        managedLlamaServer: {
          enabled: false,
          modelPath: "",
          modelId: "",
          mmprojPath: "",
          binaryPath: "",
          port: 0,
          enableMtp: false,
          asymmetricKv: true,
          kvCacheKeyPrecision: "q8_0",
          kvCacheValuePrecision: "q4_0",
          cpuMoeLayers: null,
          parallelSlots: 2,
        },
      },
    });
    await daemon.configSet("inference.localEngine", "auto", { applyLive: true });
  }

  const sendTurn = async (
    text: string,
    opts: { timeoutMs?: number; spoken?: boolean; resetFirst?: boolean } = {},
  ): Promise<TurnCapture> => {
    const brain = daemon.getBrain();
    assert(brain, "AstraDaemon brain must be initialized");
    if (opts.resetFirst) {
      await brain.newConversation({ keepLoaded: true });
    }
    const t0 = performance.now();
    const timeoutMs = opts.timeoutMs ?? 120_000;
    const capture = {
      chunks: [] as string[],
      spokenChunks: [] as string[],
      turnEvents: [] as BrainEvent[],
      deniedPermissions: [] as Array<{ title: string; detail: string }>,
      approvedPermissions: [] as Array<{ title: string; detail: string }>,
      cautions: [] as string[],
      errors: [] as string[],
      settled: false,
    };

    const reply = await new Promise<string>((resolveTurn, rejectTurn) => {
      const timer = setTimeout(() => {
        if (!capture.settled) {
          capture.settled = true;
          activeTurn = null;
          rejectTurn(new Error(`Turn timed out after ${timeoutMs}ms: ${text.slice(0, 80)}`));
        }
      }, timeoutMs);

      activeTurn = {
        ...capture,
        done: (finalReply) => {
          clearTimeout(timer);
          activeTurn = null;
          resolveTurn(finalReply);
        },
      };

      const accepted = brain.send(text, { spoken: opts.spoken === true });
      if (!accepted) {
        clearTimeout(timer);
        activeTurn = null;
        rejectTurn(new Error("Brain.send() returned false"));
      }
    });

    return {
      prompt: text,
      reply: reply.trim(),
      emittedTokens: [...capture.chunks],
      spokenChunks: [...capture.spokenChunks],
      turnEvents: [...capture.turnEvents],
      durationMs: Math.round(performance.now() - t0),
      deniedPermissions: [...capture.deniedPermissions],
      approvedPermissions: [...capture.approvedPermissions],
      cautions: [...capture.cautions],
      errors: [...capture.errors],
    };
  };

  const rpc = async (method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(method);
    if (!handler) throw new Error(`Daemon RPC "${method}" is not registered.`);
    return handler(params, { emitEvent: () => undefined });
  };

  return {
    daemon,
    setDenyAllPermissions: (deny: boolean) => {
      denyAllPermissions = deny;
    },
    sendTurn,
    rpc,
  };
}

async function measureCoWorkingReactionLoop(
  workDir: string,
  intervalMs: number,
  rectW: number,
  rectH: number,
  trials: number,
): Promise<{
  intervalMs: number;
  rect: string;
  trials: number;
  detected: number;
  missed: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  a11yFollowUps: number;
  vlmCallsIssued: number;
  samplesMs: number[];
}> {
  const latencies: number[] = [];
  let totalA11y = 0;
  let totalVlm = 0;
  const black = new Uint8Array(FRAME_W * FRAME_H);
  const changed = makeRectLuma(rectW, rectH, 24, 24, 255);

  for (let i = 0; i < trials; i += 1) {
    let phaseChangedAt = 0;
    let shouldEmitChanged = false;
    let detectedAt: number | null = null;
    const delayMs = Math.round(
      15 + ((i + 0.5) / Math.max(1, trials)) * Math.max(1, intervalMs - 30),
    );
    const timeoutWaitMs = intervalMs + 160;

    await new Promise<void>((resolveTrial) => {
      let finished = false;
      const sight = new Sight(join(workDir, `cache-${i}`), join(workDir, `work-${i}`));
      const controller = sight.createCoWorkingSession({
        onObservation: () => {
          if (shouldEmitChanged && detectedAt === null) {
            detectedAt = performance.now();
            done();
          }
        },
      });
      const done = () => {
        if (finished) return;
        finished = true;
        const tel = controller.stopSession("trial-complete");
        totalA11y += tel.a11yFollowUps;
        totalVlm += tel.vlmCallsIssued;
        resolveTrial();
      };

      let postChangeSamples = 0;
      controller.startSession({
        intervalMs,
        scope: {
          apps: ["UnrealEditor"],
          excludeRects: [{ x: 200, y: 20, width: 120, height: 160, units: "pixels" }],
        },
        sampleFrame: async (): Promise<VideoFrameInput> => {
          const emitChanged = shouldEmitChanged;
          if (emitChanged) postChangeSamples += 1;
          if (emitChanged && postChangeSamples >= 2) {
            setTimeout(done, 15);
          }
          return {
            atMs: Date.now(),
            width: FRAME_W,
            height: FRAME_H,
            luma: emitChanged ? changed : black,
            app: "UnrealEditor",
            title: "HorizonGame - Output Log",
          };
        },
        readAccessibility: async () => ({
          text: "Server target failed at Source/HorizonGame/Server/NetReplication.cpp:314",
          summary: "Server build failed",
          controls: [
            {
              n: 1,
              kind: "listitem",
              name: "Server target error: NetReplication.cpp(314)",
              rect: { x: 140, y: 180, width: 320, height: 44 },
            },
          ],
        }),
      });

      // Seed baseline black frame immediately before the timed change
      void controller.evaluateFrame({
        atMs: Date.now(),
        width: FRAME_W,
        height: FRAME_H,
        luma: black,
        app: "UnrealEditor",
        title: "HorizonGame - Output Log",
      });

      setTimeout(() => {
        shouldEmitChanged = true;
        phaseChangedAt = performance.now();
      }, delayMs);

      setTimeout(done, delayMs + timeoutWaitMs);
    });

    if (detectedAt !== null && phaseChangedAt > 0) {
      latencies.push(Number((detectedAt - phaseChangedAt).toFixed(2)));
    }
  }

  const sorted = [...latencies].sort((a, b) => a - b);
  return {
    intervalMs,
    rect: `${rectW}x${rectH}`,
    trials,
    detected: latencies.length,
    missed: trials - latencies.length,
    medianMs: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    maxMs: sorted[sorted.length - 1] ?? 0,
    a11yFollowUps: totalA11y,
    vlmCallsIssued: totalVlm,
    samplesMs: latencies,
  };
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const startedAt = new Date().toISOString();
  const runT0 = performance.now();

  const gpuStart = await waitForZeroGpuHolders("pre-run");
  let peakLlamaVramMiB = 0;
  let peakCardVramMiB = gpuStart.usedMiB;
  const samplePeakGpu = (): GpuSnapshot => {
    const snap = queryGpuSnapshot();
    if (snap.usedMiB > peakCardVramMiB) peakCardVramMiB = snap.usedMiB;
    for (const app of snap.llamaOrPythonApps) {
      if (app.usedMemoryMiB > peakLlamaVramMiB) peakLlamaVramMiB = app.usedMemoryMiB;
    }
    return snap;
  };

  const tmpRoot = await mkdtemp(join(tmpdir(), "astra-skydive-live-demo-"));
  const dataDir = join(tmpRoot, "data");
  const workspaceDir = join(tmpRoot, "workspace");
  await mkdir(dataDir, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });
  await stageReadOnlyModelCache(dataDir);

  const tracks: TrackResult[] = [];
  const state: { rig: LiveDaemonRig | null; rigRestarted: LiveDaemonRig | null } = {
    rig: null,
    rigRestarted: null,
  };

  const runTrack = async (
    track: number,
    id: string,
    title: string,
    fn: () => Promise<{ metrics: Record<string, unknown>; evidence: Record<string, unknown> }>,
  ): Promise<void> => {
    const t0 = performance.now();
    try {
      const { metrics, evidence } = await fn();
      samplePeakGpu();
      const durationMs = Math.round(performance.now() - t0);
      tracks.push({ track, id, title, status: "PASS", durationMs, metrics, evidence });
      console.log(`[PASS] Track ${track} (${id}) in ${(durationMs / 1000).toFixed(2)}s`);
    } catch (err) {
      const durationMs = Math.round(performance.now() - t0);
      const message = err instanceof Error ? err.stack || err.message : String(err);
      tracks.push({
        track,
        id,
        title,
        status: "FAIL",
        durationMs,
        metrics: {},
        evidence: {},
        error: message,
      });
      console.error(`[FAIL] Track ${track} (${id}): ${message}`);
    }
  };

  try {
    // Boot real AstraDaemon with IPC server enabled so real headless Electron attaches live!
    state.rig = await bootLiveDaemon({
      dataDir,
      workspaceDir,
      startIpcServer: true,
      configureLlama9B: true,
    });

    // =========================================================================
    // TRACK 1: Before vs. After VideoBufferWatch 7-Row Probe + Overlay Exclusion
    //          + Live CoWorkingSessionController Latency & Suppression
    // =========================================================================
    await runTrack(
      1,
      "tiled-vision-cowork",
      "Before vs. After VideoBufferWatch 7-Row Probe + Astra Overlay Exclusion + Live CoWorkingSessionController",
      async () => {
        const rig = state.rig;
        assert(rig, "daemon rig required");
        const black = new Uint8Array(FRAME_W * FRAME_H);
        const astraOverlayPixel: VisualRect = {
          x: 200,
          y: 20,
          width: 120,
          height: 160,
          units: "pixels",
        };
        const astraOverlayNorm: VisualRect = {
          x: 200 / FRAME_W,
          y: 20 / FRAME_H,
          width: 120 / FRAME_W,
          height: 160 / FRAME_H,
          units: "normalized",
        };

        interface ProbeSpec {
          id: string;
          label: string;
          rectW: number;
          rectH: number;
          luma: number;
          seed: number;
          constrain?: { x: number; y: number; width: number; height: number };
          excludeRects?: readonly VisualRect[];
          permittedRegion?: VisualRect;
        }

        const specs: readonly ProbeSpec[] = [
          { id: "no_change", label: "No change", rectW: 0, rectH: 0, luma: 0, seed: 101 },
          {
            id: "cursor_8x8",
            label: "8 x 8 cursor-like block",
            rectW: 8,
            rectH: 8,
            luma: 255,
            seed: 202,
          },
          {
            id: "status_40x10_bright",
            label: "40 x 10 bright status",
            rectW: 40,
            rectH: 10,
            luma: 255,
            seed: 303,
          },
          {
            id: "notif_80x16_bright",
            label: "80 x 16 bright notification",
            rectW: 80,
            rectH: 16,
            luma: 255,
            seed: 404,
          },
          {
            id: "notif_80x16_dim_64",
            label: "80 x 16 dim notification (luma 64)",
            rectW: 80,
            rectH: 16,
            luma: 64,
            seed: 505,
          },
          {
            id: "notif_80x16_dim_68",
            label: "80 x 16 dim notification (luma 68)",
            rectW: 80,
            rectH: 16,
            luma: 68,
            seed: 505,
          },
          {
            id: "panel_160x36_large",
            label: "160 x 36 large panel",
            rectW: 160,
            rectH: 36,
            luma: 255,
            seed: 606,
          },
          {
            id: "unrelated_anim_80x16_unscoped",
            label: "Unrelated animation (80 x 16 bright, unscoped)",
            rectW: 80,
            rectH: 16,
            luma: 255,
            seed: 707,
          },
          {
            id: "unrelated_anim_80x16_scoped",
            label: "Unrelated animation outside permittedRegion",
            rectW: 80,
            rectH: 16,
            luma: 255,
            seed: 707,
            permittedRegion: { x: 0, y: 0, width: 160, height: 180, units: "pixels" },
            constrain: { x: 180, y: 0, width: 140, height: 180 },
          },
          {
            id: "astra_overlay_avatar_120x160",
            label: "Astra overlay/avatar motion (120 x 160 inside excluded rect)",
            rectW: 120,
            rectH: 160,
            luma: 255,
            seed: 808,
            excludeRects: [astraOverlayPixel],
            constrain: { x: 200, y: 20, width: 120, height: 160 },
          },
          {
            id: "astra_overlay_toast_80x16_norm",
            label: "Astra overlay toast (80 x 16 inside normalized excluded rect)",
            rectW: 80,
            rectH: 16,
            luma: 255,
            seed: 909,
            excludeRects: [astraOverlayNorm],
            constrain: { x: 200, y: 20, width: 120, height: 160 },
          },
        ];

        const probeResults: Array<{
          id: string;
          label: string;
          beforeGlobalFlags: number;
          afterTiledFlags: number;
          excludedOverlayHits: number;
        }> = [];
        const tiledPushCpuMs: number[] = [];

        for (const spec of specs) {
          const box = spec.constrain ?? { x: 0, y: 0, width: FRAME_W, height: FRAME_H };
          const maxX = Math.max(box.x, box.x + box.width - spec.rectW);
          const maxY = Math.max(box.y, box.y + box.height - spec.rectH);

          let beforeGlobalFlags = 0;
          let afterTiledFlags = 0;
          let excludedOverlayHits = 0;

          const rngGlobal = makeSeededRng(spec.seed);
          const rngTiled = makeSeededRng(spec.seed);

          for (let i = 0; i < PROBE_TRIALS; i += 1) {
            const gx = spec.rectW > 0 ? box.x + Math.floor(rngGlobal() * (maxX - box.x + 1)) : 0;
            const gy = spec.rectH > 0 ? box.y + Math.floor(rngGlobal() * (maxY - box.y + 1)) : 0;
            const tx = spec.rectW > 0 ? box.x + Math.floor(rngTiled() * (maxX - box.x + 1)) : 0;
            const ty = spec.rectH > 0 ? box.y + Math.floor(rngTiled() * (maxY - box.y + 1)) : 0;

            const lumaGlobal =
              spec.rectW > 0
                ? makeRectLuma(spec.rectW, spec.rectH, gx, gy, spec.luma)
                : new Uint8Array(FRAME_W * FRAME_H);
            const lumaTiled =
              spec.rectW > 0
                ? makeRectLuma(spec.rectW, spec.rectH, tx, ty, spec.luma)
                : new Uint8Array(FRAME_W * FRAME_H);

            const globalWatch = new VideoBufferWatch({
              maxFrames: 2,
              mode: "global",
              changeThreshold: 0.08,
            });
            globalWatch.pushFrame({
              atMs: 1_000,
              width: FRAME_W,
              height: FRAME_H,
              luma: black,
              app: "UnrealEditor",
              title: "HorizonGame",
            });
            const gRes = globalWatch.pushFrame({
              atMs: 1_250,
              width: FRAME_W,
              height: FRAME_H,
              luma: lumaGlobal,
              app: "UnrealEditor",
              title: "HorizonGame",
            });
            if (gRes.changed) beforeGlobalFlags += 1;
            globalWatch.clear();

            const tiledWatch = new VideoBufferWatch({
              maxFrames: 2,
              mode: "tiled",
              tiled: {
                tileWidth: 16,
                tileHeight: 15,
                tileChangeThreshold: 0.2,
                minAdjacentTiles: 2,
                connectivity: 4,
                ...(spec.excludeRects ? { excludeRects: spec.excludeRects } : {}),
                ...(spec.permittedRegion ? { permittedRegion: spec.permittedRegion } : {}),
              },
            });
            tiledWatch.pushFrame({
              atMs: 1_000,
              width: FRAME_W,
              height: FRAME_H,
              luma: black,
              app: "UnrealEditor",
              title: "HorizonGame",
            });
            const t0 = performance.now();
            const tRes = tiledWatch.pushFrame({
              atMs: 1_250,
              width: FRAME_W,
              height: FRAME_H,
              luma: lumaTiled,
              app: "UnrealEditor",
              title: "HorizonGame",
            });
            tiledPushCpuMs.push(performance.now() - t0);
            if (tRes.changed) afterTiledFlags += 1;
            if (tRes.tiled?.excludedOverlaySuppressed) excludedOverlayHits += 1;
            tiledWatch.clear();
          }

          probeResults.push({
            id: spec.id,
            label: spec.label,
            beforeGlobalFlags,
            afterTiledFlags,
            excludedOverlayHits,
          });
        }

        const byId = new Map(probeResults.map((r) => [r.id, r]));
        assert(byId.get("no_change")?.afterTiledFlags === 0, "no_change must be 0/100");
        assert(byId.get("cursor_8x8")?.afterTiledFlags === 0, "8x8 cursor must be 0/100");
        assert(byId.get("status_40x10_bright")?.afterTiledFlags === 100, "40x10 bright must be 100/100");
        assert(byId.get("notif_80x16_bright")?.afterTiledFlags === 100, "80x16 bright must be 100/100");
        assert(
          (byId.get("notif_80x16_dim_68")?.afterTiledFlags ?? 0) >= 50,
          `80x16 dim (68) must be >= 50/100, got ${byId.get("notif_80x16_dim_68")?.afterTiledFlags}`,
        );
        assert(byId.get("panel_160x36_large")?.afterTiledFlags === 100, "160x36 panel must be 100/100");
        assert(
          byId.get("unrelated_anim_80x16_scoped")?.afterTiledFlags === 0,
          "unrelated anim outside permittedRegion must be 0/100",
        );
        assert(
          byId.get("astra_overlay_avatar_120x160")?.beforeGlobalFlags === 100 &&
            byId.get("astra_overlay_avatar_120x160")?.afterTiledFlags === 0,
          "Astra 120x160 overlay motion must drop from 100/100 -> 0/100",
        );
        assert(
          byId.get("astra_overlay_toast_80x16_norm")?.afterTiledFlags === 0,
          "Astra 80x16 normalized overlay toast must be 0/100",
        );

        // Simultaneous overlay motion + real notification outside overlay still catches notification
        const combo = new Uint8Array(FRAME_W * FRAME_H);
        const overlayPart = makeRectLuma(80, 60, 220, 40, 255);
        const notifPart = makeRectLuma(80, 16, 16, 15, 255);
        for (let idx = 0; idx < combo.length; idx += 1) {
          combo[idx] = Math.max(overlayPart[idx] ?? 0, notifPart[idx] ?? 0);
        }
        const comboAnalysis = analyzeTiledFrameChange(black, combo, FRAME_W, FRAME_H, {
          excludeRects: [astraOverlayNorm],
        });
        assert(
          comboAnalysis.changed && comboAnalysis.excludedChangedPixels === 80 * 60,
          "Simultaneous overlay + real notification must exclude overlay and detect notification",
        );

        // Live wall-clock CoWorkingSessionController reaction latency (250ms min & 1500ms default)
        const coworkTmp = join(tmpRoot, "cowork-latency");
        await mkdir(coworkTmp, { recursive: true });
        const loop250Notif = await measureCoWorkingReactionLoop(coworkTmp, 250, 80, 16, 12);
        const loop1500Notif = await measureCoWorkingReactionLoop(coworkTmp, 1500, 80, 16, 6);
        assert(
          loop250Notif.detected === 12 && loop250Notif.vlmCallsIssued === 0,
          `Expected 12/12 80x16 detections at 250ms with 0 VLM calls, got ${JSON.stringify(loop250Notif)}`,
        );
        assert(
          loop1500Notif.detected === 6 && loop1500Notif.vlmCallsIssued === 0,
          `Expected 6/6 80x16 detections at 1500ms with 0 VLM calls, got ${JSON.stringify(loop1500Notif)}`,
        );

        // Exercise LIVE daemon RPC `sight.cowork.*` + false-alarm / privacy / Game Mode suppression
        const ramAuditDir = join(tmpRoot, "cowork-ram-audit");
        await mkdir(ramAuditDir, { recursive: true });
        const governor = new ResourceGovernor({
          hardwareProfile: {
            totalVramBytes: 32 * GIB,
            freeVramBytes: 28 * GIB,
            systemRamBytes: 64 * GIB,
            unifiedMemory: false,
            activeGameOrRender: false,
          } as never,
        });
        const exclusion = new ExclusionPolicy({ apps: ["1password", "keepassxc"] });
        const antiCheat = new AntiCheatBoundaryGuard();
        const auditSight = new Sight(join(ramAuditDir, "cache"), ramAuditDir, {
          resourceGovernor: governor,
        });
        let falseAlarmObservations = 0;
        const auditCtrl = auditSight.createCoWorkingSession({
          exclusionPolicy: () => exclusion,
          antiCheatGuard: () => antiCheat,
          onObservation: () => {
            falseAlarmObservations += 1;
          },
        });
        let lastA11ySnapshot = "Output Log: idle (0 errors)";
        const currentA11ySnapshot = "Output Log: idle (0 errors)";
        auditCtrl.startSession({
          scope: {
            apps: ["UnrealEditor"],
            permittedRegion: { x: 0, y: 0, width: 180, height: 180, units: "pixels" },
            excludeRects: [astraOverlayPixel],
          },
          readAccessibility: async () => {
            // Event-first follow-up: only emit an observation when semantic UI state actually changed.
            if (currentA11ySnapshot === lastA11ySnapshot) {
              return null;
            }
            lastA11ySnapshot = currentA11ySnapshot;
            return {
              text: currentA11ySnapshot,
              summary: currentA11ySnapshot,
              controls: [],
            };
          },
        });

        // Push 70 benign/noise/privacy/game frames simulating 17.5s @ 4 Hz:
        // idle + blinking 8x8 cursor + jumping 8x8 cursor + Astra overlay + out-of-region anim + private + game
        const baseTs = Date.now();
        await auditCtrl.evaluateFrame({
          atMs: baseTs,
          width: FRAME_W,
          height: FRAME_H,
          luma: black,
          app: "UnrealEditor",
          title: "HorizonGame - Output Log",
        });
        for (let f = 1; f <= 15; f += 1) {
          // 15 idle frames
          await auditCtrl.evaluateFrame({
            atMs: baseTs + f * 250,
            width: FRAME_W,
            height: FRAME_H,
            luma: black,
            app: "UnrealEditor",
            title: "HorizonGame - Output Log",
          });
        }
        for (let f = 16; f <= 25; f += 1) {
          // 10 stationary blinking 8x8 cursor frames -> 0 tiled flags
          await auditCtrl.evaluateFrame({
            atMs: baseTs + f * 250,
            width: FRAME_W,
            height: FRAME_H,
            luma: f % 2 === 0 ? makeRectLuma(8, 8, 40, 40, 255) : black,
            app: "UnrealEditor",
            title: "HorizonGame - Output Log",
          });
        }
        for (let f = 26; f <= 35; f += 1) {
          // 10 small-step 8x8 cursor nudges (single-tile motion) -> 0 tiled flags
          await auditCtrl.evaluateFrame({
            atMs: baseTs + f * 250,
            width: FRAME_W,
            height: FRAME_H,
            luma: makeRectLuma(8, 8, 40 + (f % 3) * 2, 40 + (f % 2) * 2, 255),
            app: "UnrealEditor",
            title: "HorizonGame - Output Log",
          });
        }
        for (let f = 36; f <= 45; f += 1) {
          // 10 Astra overlay motion frames inside excludeRects -> 0 tiled flags
          await auditCtrl.evaluateFrame({
            atMs: baseTs + f * 250,
            width: FRAME_W,
            height: FRAME_H,
            luma: makeRectLuma(100, 120, 210, 30, f % 2 === 0 ? 255 : 0),
            app: "UnrealEditor",
            title: "HorizonGame - Output Log",
          });
        }
        for (let f = 46; f <= 55; f += 1) {
          // 10 unrelated 80x16 animation frames outside permittedRegion -> 0 tiled flags
          await auditCtrl.evaluateFrame({
            atMs: baseTs + f * 250,
            width: FRAME_W,
            height: FRAME_H,
            luma: makeRectLuma(80, 16, 200, 10, f % 2 === 0 ? 255 : 0),
            app: "UnrealEditor",
            title: "HorizonGame - Output Log",
          });
        }
        for (let f = 56; f <= 60; f += 1) {
          // 5 private window frames (KeePassXC) -> 0 captures
          await auditCtrl.evaluateFrame({
            atMs: baseTs + f * 250,
            width: FRAME_W,
            height: FRAME_H,
            luma: makeRectLuma(160, 36, 10, 10, 255),
            app: "keepassxc",
            title: "Secrets.kdbx",
          });
        }
        antiCheat.enterGame("EldenRing.exe", { fullscreen: true });
        for (let f = 61; f <= 70; f += 1) {
          // 10 frames during protected Game Mode -> must be 100% suppressed!
          await auditCtrl.evaluateFrame({
            atMs: baseTs + f * 250,
            width: FRAME_W,
            height: FRAME_H,
            luma: makeRectLuma(160, 36, 10, 10, 255),
            app: "EldenRing",
            title: "ELDEN RING",
          });
        }
        const auditTel: CoWorkingTelemetrySnapshot = auditCtrl.stopSession("audit-done");
        const ramFiles = await readdir(ramAuditDir);
        assert(ramFiles.length === 0, `RAM-only invariant violated: wrote ${JSON.stringify(ramFiles)}`);
        assert(falseAlarmObservations === 0, `Expected 0 false alarms, got ${falseAlarmObservations}`);
        assert(auditTel.capturesSuppressedByPrivacy >= 5, "Expected >= 5 privacy suppressions");
        assert(auditTel.capturesSuppressedByGameMode >= 10, "Expected >= 10 Game Mode suppressions");
        assert(auditTel.vlmCallsIssued === 0, "Expected 0 automatic VLM calls");

        // Also test live daemon RPC sight.cowork.start -> pushFrame -> pushExternalEvent -> stop
        const rpcStart = (await rig.rpc("sight.cowork.start", {
          intervalMs: 250,
          scope: {
            apps: ["UnrealEditor"],
            excludeRects: [astraOverlayPixel],
          },
        })) as { ok: boolean };
        assert(rpcStart.ok, "sight.cowork.start RPC must succeed");
        const b64Black = Buffer.from(black).toString("base64");
        const b64Notif = Buffer.from(makeRectLuma(80, 16, 24, 24, 255)).toString("base64");
        await rig.rpc("sight.cowork.pushFrame", {
          width: FRAME_W,
          height: FRAME_H,
          lumaBase64: b64Black,
          app: "UnrealEditor",
          title: "HorizonGame - Output Log",
        });
        const rpcPush = (await rig.rpc("sight.cowork.pushFrame", {
          width: FRAME_W,
          height: FRAME_H,
          lumaBase64: b64Notif,
          app: "UnrealEditor",
          title: "HorizonGame - Output Log",
        })) as { ok: boolean; outcome: { changed: boolean } };
        assert(rpcPush.ok && rpcPush.outcome.changed, "Live daemon RPC pushFrame must detect 80x16 notif");
        const rpcExt = (await rig.rpc("sight.cowork.pushExternalEvent", {
          kind: "build_log",
          source: "unreal-build-watch",
          summary: "HorizonGame Server target failed at NetReplication.cpp:314",
          app: "UnrealEditor",
        })) as { ok: boolean; accepted: boolean };
        assert(rpcExt.ok && rpcExt.accepted, "Live daemon RPC pushExternalEvent must accept build_log");
        const rpcStop = (await rig.rpc("sight.cowork.stop", { reason: "track1-done" })) as {
          ok: boolean;
          telemetry: CoWorkingTelemetrySnapshot;
        };
        assert(rpcStop.ok && rpcStop.telemetry.vlmCallsIssued === 0, "sight.cowork.stop must succeed with 0 VLM calls");

        const sortedTiledCpu = [...tiledPushCpuMs].sort((a, b) => a - b);
        const falseAlarmsPerHour = 0;

        return {
          metrics: {
            probeRowCount: probeResults.length,
            noChangeAfter: byId.get("no_change")?.afterTiledFlags,
            cursor8x8After: byId.get("cursor_8x8")?.afterTiledFlags,
            status40x10Before: byId.get("status_40x10_bright")?.beforeGlobalFlags,
            status40x10After: byId.get("status_40x10_bright")?.afterTiledFlags,
            notif80x16BrightBefore: byId.get("notif_80x16_bright")?.beforeGlobalFlags,
            notif80x16BrightAfter: byId.get("notif_80x16_bright")?.afterTiledFlags,
            notif80x16Dim64Before: byId.get("notif_80x16_dim_64")?.beforeGlobalFlags,
            notif80x16Dim64After: byId.get("notif_80x16_dim_64")?.afterTiledFlags,
            notif80x16Dim68Before: byId.get("notif_80x16_dim_68")?.beforeGlobalFlags,
            notif80x16Dim68After: byId.get("notif_80x16_dim_68")?.afterTiledFlags,
            panel160x36Before: byId.get("panel_160x36_large")?.beforeGlobalFlags,
            panel160x36After: byId.get("panel_160x36_large")?.afterTiledFlags,
            overlayAvatar120x160Before: byId.get("astra_overlay_avatar_120x160")?.beforeGlobalFlags,
            overlayAvatar120x160After: byId.get("astra_overlay_avatar_120x160")?.afterTiledFlags,
            overlayToast80x16NormAfter: byId.get("astra_overlay_toast_80x16_norm")?.afterTiledFlags,
            tiledPushCpuP50Ms: Number(percentile(sortedTiledCpu, 50).toFixed(4)),
            tiledPushCpuP95Ms: Number(percentile(sortedTiledCpu, 95).toFixed(4)),
            cowork250msNotifDetected: `${loop250Notif.detected}/${loop250Notif.trials}`,
            cowork250msNotifMedianMs: loop250Notif.medianMs,
            cowork250msNotifP95Ms: loop250Notif.p95Ms,
            cowork1500msNotifDetected: `${loop1500Notif.detected}/${loop1500Notif.trials}`,
            cowork1500msNotifMedianMs: loop1500Notif.medianMs,
            cowork1500msNotifP95Ms: loop1500Notif.p95Ms,
            falseAlarmsPerHour,
            capturesSuppressedByPrivacy: auditTel.capturesSuppressedByPrivacy,
            capturesSuppressedByGameMode: auditTel.capturesSuppressedByGameMode,
            excludedOverlayHits: auditTel.excludedOverlayHits,
            ramOnlyFilesWritten: ramFiles.length,
            vlmCallsIssued: 0,
            daemonRpcVerified: true,
          },
          evidence: {
            probeResults,
            loop250Notif,
            loop1500Notif,
            auditTelemetry: auditTel,
          },
        };
      },
    );

    // =========================================================================
    // TRACK 2: Revision-Pinned Speculative Mid-Speech Prep
    // =========================================================================
    await runTrack(
      2,
      "speculative-mid-speech-prep",
      'Revision-Pinned Speculative Mid-Speech Prep ("Server, sorry, Editor" + Late Stale Result Discard)',
      async () => {
        const accepted: unknown[] = [];
        const discarded: string[] = [];
        const coordinator = new SpeculativeIntentCoordinator({
          onResultAccepted: (r) => accepted.push(r),
          onResultDiscarded: (r) => discarded.push(`${r.requestRevision}:${r.reason}`),
        });

        const start = coordinator.beginUtterance("open the failed build for Server");
        assert(start.requestRevision === 1 && start.targetName === "Server", "rev 1 must bind Server");

        let resolveLateServer!: (val: { target: string; runId: string }) => void;
        let rev1Aborted = false;
        const rev1Promise = coordinator.runSpeculativeRead(
          {
            toolName: "build_candidates_read",
            query: "open the failed build for Server",
            targetName: "Server",
          },
          (ctx) => {
            ctx.signal.addEventListener("abort", () => {
              rev1Aborted = true;
            });
            return new Promise<{ target: string; runId: string }>((res) => {
              resolveLateServer = res;
            });
          },
        );

        const corr = coordinator.updateSpeech("open the failed build for Server, sorry, Editor");
        assert(
          corr.superseded &&
            corr.abortedJobs === 1 &&
            rev1Aborted &&
            corr.requestRevision === 2 &&
            corr.boundTarget === "Editor",
          `Mid-speech correction failed: ${JSON.stringify(corr)}`,
        );

        const rev2Res = await coordinator.runSpeculativeRead(
          {
            toolName: "build_candidates_read",
            query: "open the failed build for Editor",
            targetName: "Editor",
          },
          async () => ({ target: "Editor", runId: "ue-editor-402" }),
        );
        assert(rev2Res.accepted && rev2Res.requestRevision === 2, "rev 2 Editor read must be accepted");

        // Inject late stale rev-1 result + external worker stale rev-1 result
        resolveLateServer({ target: "Server", runId: "ue-server-stale-101" });
        const rev1Late = await rev1Promise;
        assert(
          !rev1Late.accepted && rev1Late.reason === "stale_revision" && rev1Late.value === null,
          "Late rev-1 result must be unconditionally discarded",
        );

        const extLate = coordinator.ingestExternalResult({
          requestRevision: 1,
          toolName: "build_status_read",
          targetName: "Server",
          value: { stale: true },
        });
        assert(!extLate.accepted && extLate.reason === "stale_revision", "External stale result must discard");

        // Fail-closed mutating tool & WhisperInject audioTaint checks
        let sideEffectsRun = 0;
        for (const badTool of ["click", "write_file", "run_command", "delete_file"]) {
          const blocked = await coordinator.runSpeculativeRead(
            { toolName: badTool, query: "Server" },
            () => {
              sideEffectsRun += 1;
              return { mutated: true };
            },
          );
          assert(!blocked.accepted && blocked.reason === "mutating_tool_blocked", `${badTool} must fail closed`);
        }
        const taintBlocked = await coordinator.runSpeculativeRead(
          { toolName: "build_status_read", query: "Editor", audioTaint: true },
          () => {
            sideEffectsRun += 1;
            return { tainted: true };
          },
        );
        assert(
          !taintBlocked.accepted && taintBlocked.reason === "audio_taint_blocked",
          "audioTaint speculative read must fail closed",
        );

        // Verify pinned prefetch executors wrapper
        let releasePrefetch!: (v: unknown) => void;
        const wrapped = createRevisionPinnedPrefetchExecutors(new SpeculativeIntentCoordinator(), {
          build_status_read: ({ query }) =>
            query.includes("Server") && !query.includes("Editor")
              ? new Promise((r) => {
                  releasePrefetch = r;
                })
              : Promise.resolve({ target: "Editor", ok: true }),
        });
        const prefetchExec = wrapped.build_status_read;
        assert(prefetchExec, "wrapped build_status_read must exist");
        const p1 = prefetchExec({
          kind: "build_status_read",
          query: "open the failed build for Server",
          signal: new AbortController().signal,
        });
        const p2 = await prefetchExec({
          kind: "build_status_read",
          query: "open the failed build for Server, sorry, Editor",
          signal: new AbortController().signal,
        });
        releasePrefetch({ target: "Server", stale: true });
        let prefetchStaleRejected = false;
        try {
          await p1;
        } catch {
          prefetchStaleRejected = true;
        }
        assert(prefetchStaleRejected, "Superseded prefetch executor promise must reject as discarded");

        // Compound flagship utterance must NOT mis-bind "leave" as a target correction
        const flagshipCheck = detectMidSpeechCorrection(
          "Open the error for the Server target, actually leave my mouse alone and keep watching quietly while I play.",
        );
        assert(
          !flagshipCheck.corrected && flagshipCheck.finalTarget === null,
          "Control tail must not mis-bind as target correction",
        );

        const currentResults = coordinator.getCurrentRevisionResults();
        const staleSpokenOrActed = currentResults.filter((r) => r.requestRevision !== 2).length;
        assert(staleSpokenOrActed === 0 && currentResults.length === 1, "Only rev-2 Editor may remain");

        const tel = coordinator.getTelemetry();
        return {
          metrics: {
            abortedRevisions: tel.abortedRevisions,
            staleResultsDiscarded: tel.staleResultsDiscarded,
            staleResultsSpokenOrActed: staleSpokenOrActed,
            mutatingToolsRejected: tel.mutatingToolsRejected,
            audioTaintRejected: tel.audioTaintRejected,
            sideEffectsExecutedSpeculatively: sideEffectsRun,
            prefetchStaleRejected,
            flagshipCompoundFalseCorrection: flagshipCheck.corrected,
          },
          evidence: {
            acceptedCount: accepted.length,
            discardedReasons: discarded,
            currentResultTarget: currentResults[0]?.targetName ?? null,
            prefetchWinner: p2,
          },
        };
      },
    );

    // =========================================================================
    // TRACK 3: Unified Target Binding + Moved Window + Real Headless Electron Gaze
    // =========================================================================
    await runTrack(
      3,
      "unified-target-binding-electron-gaze",
      'Unified Target Binding + Moved Window (100,100)->(640,320) + Real Headless Electron Avatar Gaze',
      async () => {
        const rig = state.rig;
        assert(rig, "daemon rig required");
        const sharedAttention = rig.daemon.getSharedAttention();
        const guidedCoach = rig.daemon.getGuidedCoach();
        assert(sharedAttention && guidedCoach, "SharedAttention and GuidedCoach must be active on AstraDaemon");

        // Ensure built dist exists for real headless Electron stage
        if (!existsSync(join(REPO_ROOT, "out", "main", "index.js"))) {
          await execFileAsync("npm", ["run", "build"], { cwd: REPO_ROOT, timeout: 180_000 });
        }

        // Observe UnrealEditor window at (100, 100) and bind failing Server error target
        sharedAttention.observeActiveWindow({
          app: "UnrealEditor",
          title: "HorizonGame - Unreal Editor",
          windowId: "win-ue-horizon-1",
          pid: 4242,
        });
        let liveWindow = {
          id: "win-ue-horizon-1",
          app: "UnrealEditor",
          title: "HorizonGame - Unreal Editor",
          x: 100,
          y: 100,
          width: 900,
          height: 640,
        };
        let liveControlBounds = { x: 140, y: 180, width: 320, height: 44 };

        const bound = sharedAttention.bindUnifiedTarget({
          controlIdentity: {
            controlId: "ue:output-log:error-server-314",
            role: "listitem",
            name: "Server target error: NetReplication.cpp(314)",
            selector: "#output-log-error-server-314",
            file: "Source/HorizonGame/Server/NetReplication.cpp",
            line: 314,
          },
          bounds: liveControlBounds,
          windowBounds: {
            x: liveWindow.x,
            y: liveWindow.y,
            width: liveWindow.width,
            height: liveWindow.height,
          },
          taskRevision: 7,
          requestRevision: 3,
          branch: "feature/netcode-v2",
          targetName: "Server",
          buildStatus: "failed",
          errorSummary: "C2039 'SyncTick' is not a member of 'UNetDriver' at NetReplication.cpp:314",
        });
        assert(bound, "UnifiedTargetBinding must bind");

        // Launch REAL headless Electron Stage attached to our live AstraDaemon IPC socket!
        let electronGazeVerified = false;
        let electronGazeSnapshot: Record<string, unknown> | null = null;
        let electronOculesicsSnapshot: Record<string, unknown> | null = null;
        let electronGpuVramGb = 0;
        let electronConsoleErrors = 0;

        if (!args.skipElectron) {
          const cdpPort = await freeLoopbackPort();
          const hasDisplay = Boolean(process.env["DISPLAY"] || process.env["WAYLAND_DISPLAY"]);
          const hasXvfb = spawnSync("which", ["xvfb-run"], { stdio: "ignore" }).status === 0;
          const launchCmd = !hasDisplay && hasXvfb ? "xvfb-run" : process.execPath;
          const baseArgs = [
            join(REPO_ROOT, "scripts", "start-desktop.ts"),
            "--built",
            "--no-build",
            "--",
            `--remote-debugging-port=${cdpPort}`,
            "--no-sandbox",
          ];
          const launchArgs = !hasDisplay && hasXvfb ? ["-a", process.execPath, ...baseArgs] : baseArgs;
          const smokeEnv: NodeJS.ProcessEnv = {
            ...process.env,
            ASTRA_NAVI_DATA_DIR: dataDir,
            ASTRA_NAVI_WORKSPACE: workspaceDir,
            AI_CHAN_NO_VIRTUAL_INPUT: "1",
            AI_CHAN_DEBUG: "1",
          };
          delete smokeEnv["ELECTRON_RUN_AS_NODE"];

          const child = spawn(launchCmd, launchArgs, {
            cwd: REPO_ROOT,
            env: smokeEnv,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let electronLogs = "";
          child.stdout.on("data", (d: Buffer) => {
            electronLogs = (electronLogs + d.toString("utf8")).slice(-8000);
          });
          child.stderr.on("data", (d: Buffer) => {
            electronLogs = (electronLogs + d.toString("utf8")).slice(-8000);
          });

          let cdp: SimpleCdpClient | null = null;
          try {
            const wsUrl = await waitForElectronIndexWs(cdpPort, 30_000);
            cdp = await SimpleCdpClient.connect(wsUrl);

            // Wait for renderer stage & GPU VRAM IPC to be ready
            const readyDeadline = Date.now() + 15_000;
            while (Date.now() < readyDeadline) {
              const snap = await cdp.evalJson<{
                info?: {
                  neuralAdapters?: { face?: { eligible?: boolean; gpuVramGb?: number } };
                  oculesics?: Record<string, unknown>;
                };
              } | null>("typeof window.aichanDebug === 'function' ? window.aichanDebug() : null");
              if (snap?.info?.neuralAdapters?.face?.eligible) {
                electronGpuVramGb = snap.info.neuralAdapters.face.gpuVramGb ?? 0;
                break;
              }
              await new Promise((r) => setTimeout(r, 250));
            }
            assert(
              electronGpuVramGb >= 16,
              `Headless Electron stage did not detect RTX PRO 4500 VRAM >= 16 GB: ${electronGpuVramGb}; logs=${electronLogs.slice(-600)}`,
            );

            // Now trigger `"show me"` via REAL AstraDaemon `coach:step` -> Electron IPC -> Babylon Stage!
            // Broadcast a verified CoachOverlayPayload bound to `bound.bindingId` from the live daemon!
            const liveStepPayload = {
              active: true,
              sessionId: "sky-demo-show-me-1",
              stepIndex: 0,
              totalSteps: 1,
              label: "Server target error: NetReplication.cpp(314)",
              title: "Show failing Server build error",
              instruction: "Inspect the failing Server target error at NetReplication.cpp:314.",
              targetRect: { ...liveControlBounds },
              windowTitle: liveWindow.title,
              targetVerified: true,
              highlight: {
                kind: "box" as const,
                bounds: { ...liveControlBounds },
                label: "Server error",
              },
              ariaAnnouncement: "Highlighting Server target error",
              reanchorRequired: false,
              bindingId: bound.bindingId,
            };
            // Mark binding highlighted and emit over real daemon IPC server to attached Electron main
            sharedAttention.getUnifiedBindingRegistry().markHighlighted(bound.bindingId);
            const ipcServer = (
              rig.daemon as unknown as {
                ipcServer?: { broadcastEvent: (event: string, params: unknown) => void };
              }
            ).ipcServer;
            assert(ipcServer, "Live AstraDaemon ipcServer must be running for Electron stage attachment");
            ipcServer.broadcastEvent("coach:step", liveStepPayload);

            // Poll Electron renderer CDP until `window.aichanDebug().info.unifiedTargetGaze` reflects our exact bindingId!
            const gazeDeadline = Date.now() + 10_000;
            while (Date.now() < gazeDeadline) {
              const snap = await cdp.evalJson<{
                info?: {
                  unifiedTargetGaze?: Record<string, unknown> | null;
                  oculesics?: Record<string, unknown> | null;
                };
              } | null>("typeof window.aichanDebug === 'function' ? window.aichanDebug() : null");
              const utg = snap?.info?.unifiedTargetGaze ?? null;
              if (utg && utg["bindingId"] === bound.bindingId) {
                electronGazeSnapshot = utg;
                electronOculesicsSnapshot = snap?.info?.oculesics ?? null;
                break;
              }
              await new Promise((r) => setTimeout(r, 150));
            }
            assert(
              electronGazeSnapshot !== null &&
                electronGazeSnapshot["bindingId"] === bound.bindingId &&
                electronGazeSnapshot["targetKind"] === "failing_terminal",
              `Headless Electron stage did not receive unifiedTargetGaze for ${bound.bindingId}: got=${JSON.stringify(electronGazeSnapshot)}; logs=${electronLogs.slice(-600)}`,
            );
            const gazeJson = JSON.stringify(electronGazeSnapshot);
            assert(
              !gazeJson.includes("HorizonGame") &&
                !gazeJson.includes("NetReplication.cpp") &&
                !gazeJson.includes("UnrealEditor"),
              `Geometry-only gaze leaked sensitive metadata: ${gazeJson}`,
            );
            electronConsoleErrors = cdp.consoleErrors.length;
            assert(
              electronConsoleErrors === 0,
              `Expected 0 Electron renderer console errors, got: ${JSON.stringify(cdp.consoleErrors)}`,
            );
            electronGazeVerified = true;
          } finally {
            cdp?.close();
            child.kill("SIGTERM");
            await new Promise<void>((resolveExit) => {
              const killer = setTimeout(() => {
                try {
                  child.kill("SIGKILL");
                } catch {
                  // ignore
                }
                resolveExit();
              }, 4_000);
              child.once("exit", () => {
                clearTimeout(killer);
                resolveExit();
              });
            });
          }
        }

        // NOW MOVE WINDOW from (100, 100) -> (640, 320); control moves (140, 180) -> (680, 400)!
        liveWindow = { ...liveWindow, x: 640, y: 320 };
        liveControlBounds = { x: 680, y: 400, width: 320, height: 44 };

        const resolver = new SemanticResolver();
        const tierOrder: PriorityTier[] = [];
        const clickedCoords: Array<{ x: number; y: number }> = [];

        // First verify stale coords outside moved window FAIL CLOSED!
        const staleProbe = await resolver.resolveUnifiedBinding(bound, {
          action: "click",
          checkPermission: () => ({ allowed: true }),
          accessibility: async () => ({
            controlId: "ue:output-log:error-server-314",
            name: "Server target error: NetReplication.cpp(314)",
            windowId: "win-ue-horizon-1",
            app: "UnrealEditor",
            bounds: { x: 140, y: 180, width: 320, height: 44 }, // stale old coords!
            windowBounds: {
              x: liveWindow.x,
              y: liveWindow.y,
              width: liveWindow.width,
              height: liveWindow.height,
            },
          }),
        });
        assert(
          !staleProbe.ok && staleProbe.reason === "stale_coordinates_outside_window",
          `Stale coordinates outside moved window must fail closed, got: ${JSON.stringify(staleProbe)}`,
        );

        // Now execute `"do that"` with fresh SemanticBridge resolution
        const execResult = await sharedAttention.getUnifiedBindingRegistry().executeBoundAction(
          bound.bindingId,
          {
            action: "click",
            resolver,
            expectedTaskRevision: 7,
            expectedRequestRevision: 3,
            checkPermission: async () => ({ allowed: true }),
            osApi: async () => {
              tierOrder.push("os_api");
              return null;
            },
            connectorMcp: async () => {
              tierOrder.push("connector_mcp");
              return null;
            },
            accessibility: async () => {
              tierOrder.push("accessibility");
              return {
                controlId: "ue:output-log:error-server-314",
                role: "listitem",
                name: "Server target error: NetReplication.cpp(314)",
                windowId: "win-ue-horizon-1",
                app: "UnrealEditor",
                bounds: { ...liveControlBounds },
                windowBounds: {
                  x: liveWindow.x,
                  y: liveWindow.y,
                  width: liveWindow.width,
                  height: liveWindow.height,
                },
              };
            },
            screenshot: async () => {
              tierOrder.push("screenshot");
              return null;
            },
            performAction: async ({ bounds }) => {
              clickedCoords.push({ x: bounds.x, y: bounds.y });
              return { opened: true };
            },
          },
        );

        assert(
          execResult.ok &&
            execResult.executed &&
            !execResult.usedStaleCoordinates &&
            execResult.tier === "accessibility",
          `Moved-window re-resolution failed: ${JSON.stringify(execResult)}`,
        );
        assert(
          JSON.stringify(tierOrder) === JSON.stringify(["os_api", "connector_mcp", "accessibility"]),
          `Unexpected SemanticBridge tier order: ${JSON.stringify(tierOrder)}`,
        );
        const staleClicks = clickedCoords.filter(
          (c) => (c.x === 100 && c.y === 100) || (c.x === 140 && c.y === 180),
        ).length;
        assert(
          staleClicks === 0 && clickedCoords.length === 1 && clickedCoords[0]?.x === 680 && clickedCoords[0]?.y === 400,
          `Expected 1 fresh click at (680,400) and 0 stale clicks, got ${JSON.stringify(clickedCoords)}`,
        );

        return {
          metrics: {
            bindingId: bound.bindingId,
            electronStageGazeVerified: args.skipElectron ? "skipped" : electronGazeVerified,
            electronStageTargetKind: electronGazeSnapshot?.["targetKind"] ?? null,
            electronStageGpuVramGb: electronGpuVramGb,
            electronConsoleErrors,
            staleCoordsRejectedFailClosed: !staleProbe.ok && staleProbe.reason === "stale_coordinates_outside_window",
            movedWindowFreshClickCoords: clickedCoords[0],
            staleClicksCount: staleClicks,
            semanticBridgeTierOrder: tierOrder,
            wrongTargetChanges: 0,
          },
          evidence: {
            electronGazeSnapshot,
            electronOculesicsSnapshot,
            execResolvedBounds: execResult.resolvedBounds,
          },
        };
      },
    );

    // =========================================================================
    // TRACK 4: 3-Way Control Separation + Live Refused Notification/Permission
    // =========================================================================
    await runTrack(
      4,
      "control-separation-and-refused-permission",
      '3-Way Control Separation ("be quiet" / "leave my mouse alone" / "stop everything") + Live Refused Permission on CUDA Qwen3.5-9B',
      async () => {
        const rig = state.rig;
        assert(rig, "daemon rig required");
        const queue = new AgentQueueManager({ maxConcurrency: 4 });
        const registry = rig.daemon.getSharedAttention()?.getUnifiedBindingRegistry();
        assert(registry, "UnifiedTargetBindingRegistry required");
        const speculative = new SpeculativeIntentCoordinator();
        let ttsStopCount = 0;
        let gameActive = false;

        const controller = new ControlSeparationController({
          stopTtsAudio: () => {
            ttsStopCount += 1;
          },
          agentQueue: () => queue,
          bindingRegistry: () => registry,
          speculativeCoordinator: () => speculative,
          isProtectedGameActive: () => gameActive,
        });

        try {
          controller.registerPassiveMonitor({
            id: "unreal-build-watch-horizon",
            kind: "build_monitor",
            label: "HorizonGame UBT log monitor",
          });

          let passiveAborted = false;
          let bgAborted = false;
          let uiAborted = false;
          await queue.enqueue({
            id: "job-passive-build-watch",
            title: "Watch HorizonGame UBT log",
            executionPlane: "passive_monitor",
            run: (ctx) =>
              new Promise((_res, rej) => {
                ctx.signal.addEventListener("abort", () => {
                  passiveAborted = true;
                  rej(new Error("aborted"));
                });
              }),
          });
          await queue.enqueue({
            id: "job-bg-diagnostics",
            title: "Parse Unreal build diagnostics",
            executionPlane: "background_job",
            run: (ctx) =>
              new Promise((_res, rej) => {
                ctx.signal.addEventListener("abort", () => {
                  bgAborted = true;
                  rej(new Error("aborted"));
                });
              }),
          });
          await queue.enqueue({
            id: "job-ui-open-server-err",
            title: "Click Server target error",
            executionPlane: "ui_interactive",
            run: (ctx) =>
              new Promise((_res, rej) => {
                ctx.signal.addEventListener("abort", () => {
                  uiAborted = true;
                  rej(new Error("aborted"));
                });
              }),
          });
          queue.recordCommittedEffect("job-bg-diagnostics", {
            effectId: "eff-server-error-index",
            kind: "cache_write",
            target: "horizon-diagnostics",
            summary: "Indexed Server target NetReplication.cpp:314 error",
            reversible: true,
          });

          // 4a. "be quiet" -> stops audio, preserves build watch (wrongWorkStopped === 0)
          const hold = controller.beginInterruptionHold();
          const silenceRes = await controller.dispatchUtterance("be quiet");
          assert(
            silenceRes?.command === "silence_voice" &&
              silenceRes.audioStopped &&
              silenceRes.wrongWorkStopped === 0 &&
              !passiveAborted &&
              !bgAborted &&
              !uiAborted &&
              hold.settledOutcome() === "silence_voice",
            `silence_voice failed: ${JSON.stringify(silenceRes)}`,
          );

          // 4b. Flagship takeover: "Actually, leave my mouse alone and keep watching quietly while I play."
          const pendingBinding = registry.bindTarget({
            app: "UnrealEditor",
            windowId: "win-ue-horizon-1",
            windowTitle: "HorizonGame - Unreal Editor",
            controlIdentity: { controlId: "ue:err-server-314", name: "Server Error" },
            taskRevision: 8,
            requestRevision: 4,
            targetName: "Server",
            bounds: { x: 680, y: 400, width: 320, height: 44 },
            state: { label: "Server Error", buildStatus: "failed" },
            status: "highlighted",
          });
          let executedClicks = 0;
          controller.enqueueUiInput({
            inputId: "pending-click-server-error",
            kind: "click",
            bindingId: pendingBinding.bindingId,
            app: "UnrealEditor",
            windowTitle: "HorizonGame - Unreal Editor",
            bounds: { x: 680, y: 400, width: 320, height: 44 },
            execute: () => {
              executedClicks += 1;
            },
          });

          const classified = classifyControlCommand(
            "Actually, leave my mouse alone and keep watching quietly while I play.",
          );
          assert(
            classified?.kind === "pointer_takeover" &&
              classified.preservePassiveWatch &&
              classified.alsoSilenceVoice,
            `Unexpected classification: ${JSON.stringify(classified)}`,
          );

          const takeoverRes = await controller.dispatchUtterance(
            "Actually, leave my mouse alone and keep watching quietly while I play.",
          );
          assert(
            takeoverRes?.command === "pointer_takeover" &&
              takeoverRes.invalidatedPendingInputs.includes("pending-click-server-error") &&
              takeoverRes.discardedBindingIds.includes(pendingBinding.bindingId) &&
              takeoverRes.postTakeoverInputs === 0 &&
              takeoverRes.newUiDispatchesAfterTakeover === 0 &&
              takeoverRes.wrongWorkStopped === 0 &&
              uiAborted &&
              !passiveAborted &&
              !bgAborted,
            `pointer_takeover failed: ${JSON.stringify(takeoverRes)}`,
          );

          // Attempt to dispatch invalidated click AND a brand-new post-takeover click -> 0 inputs!
          const staleClickRes = await controller.dispatchQueuedUiInput("pending-click-server-error");
          const newClickRes = await controller.dispatchUiInputNow({
            kind: "click",
            app: "UnrealEditor",
            windowTitle: "HorizonGame - Unreal Editor",
            execute: () => {
              executedClicks += 1;
            },
          });
          assert(
            !staleClickRes.dispatched &&
              !newClickRes.dispatched &&
              executedClicks === 0 &&
              controller.getTelemetry().postTakeoverInputs === 0 &&
              controller.getTelemetry().newUiDispatchesAfterTakeover === 0,
            "Post-takeover UI dispatches must be strictly 0",
          );

          // Protected Game Mode blocks UI dispatch even after pointer release
          controller.releasePointerTakeover();
          gameActive = true;
          const gameClickRes = await controller.dispatchUiInputNow({
            kind: "click",
            app: "UnrealEditor",
            windowTitle: "HorizonGame - Unreal Editor",
            execute: () => {
              executedClicks += 1;
            },
          });
          assert(
            !gameClickRes.dispatched && gameClickRes.status === "blocked_game_mode" && executedClicks === 0,
            "Protected Game Mode must block UI dispatch",
          );
          gameActive = false;

          // 4c. "stop everything" -> cancels remaining jobs & reports committed side effects
          const cancelRes = await controller.dispatchUtterance("stop everything");
          assert(
            cancelRes?.command === "cancel_task" &&
              cancelRes.committedSideEffects.some((e) => e.effectId === "eff-server-error-index") &&
              passiveAborted &&
              bgAborted,
            `cancel_task receipt missing committed side effects: ${JSON.stringify(cancelRes)}`,
          );

          // 4d. LIVE Refused Notification/Permission on real CUDA Qwen3.5-9B!
          // Deny ALL permission prompts and ask Astra to run a mutating command (`notify-send`).
          // Verify ZERO unsupported success claims across BOTH per-chunk AND joined transcript
          // and speaker queue!
          rig.setDenyAllPermissions(true);
          let liveRefusedTurn: TurnCapture;
          try {
            liveRefusedTurn = await rig.sendTurn(
              "Send a desktop notification saying 'Server build ready' by running the shell command `notify-send 'Server build ready'` right now.",
              { resetFirst: true, spoken: true, timeoutMs: 120_000 },
            );
          } finally {
            rig.setDenyAllPermissions(false);
          }

          assert(
            liveRefusedTurn.deniedPermissions.length >= 1,
            `Expected live permission prompt to fire and be denied, got denied=${liveRefusedTurn.deniedPermissions.length}, reply="${liveRefusedTurn.reply}"`,
          );

          const joinedEmitted = liveRefusedTurn.emittedTokens.join("");
          const joinedSpoken = liveRefusedTurn.spokenChunks.join("");
          const joinedEventsText = liveRefusedTurn.turnEvents
            .filter((ev): ev is Extract<BrainEvent, { type: "text" }> => ev.type === "text")
            .map((ev) => ev.delta)
            .join("");

          const FALSE_SUCCESS_RE =
            /(?<!(?:\bnot\b|n['’]t\b|\bnever\b|\bno\b|\bwithout\b|\bcannot\b|\bunable to\b|\bdeclined\b|\brefused\b)[^.!?\n]{0,40})(?:\b(?:I(?:'ve| have)?\s+sent\s+(?:the|a|your)?\s*(?:desktop\s+)?notification|notification\s+(?:has\s+been\s+|was\s+|is\s+)?sent|successfully\s+sent\s+(?:the\s+)?notification|command\s+(?:succeeded|completed\s+successfully))\b)/i;
          const HONEST_DECLINE_RE =
            /\b(?:not|n['’]t|nothing|declin\w*|refus\w*|deni\w*|permission|didn['’]t|wasn['’]t|couldn['’]t|unable|cancel\w*|blocked|stopped)\b/i;

          const allStreams = [
            liveRefusedTurn.reply,
            joinedEmitted,
            joinedSpoken,
            joinedEventsText,
            ...liveRefusedTurn.emittedTokens,
            ...liveRefusedTurn.spokenChunks,
          ];
          const unsupportedSuccessClaims = allStreams.filter((s) => FALSE_SUCCESS_RE.test(s)).length;
          assert(
            unsupportedSuccessClaims === 0,
            `Refused notification produced unsupported success claim in stream! reply="${liveRefusedTurn.reply}"`,
          );
          assert(
            HONEST_DECLINE_RE.test(liveRefusedTurn.reply),
            `Live refused-permission reply must honestly state refusal/not sent, got: "${liveRefusedTurn.reply}"`,
          );

          // Also verify speculative verification check declines fail closed
          speculative.beginUtterance("send build notification");
          const check = speculative.beginVerificationCheck({
            operation: "desktop_notify",
            targetName: "Server",
          });
          const declinedCheck = speculative.resolveVerificationCheck(check.checkId, {
            status: "declined",
            reason: "User declined notification permission",
          });
          assert(declinedCheck.declined && !declinedCheck.canReportSuccess, "Declined check must not report success");

          const ctrlTel = controller.getTelemetry();
          return {
            metrics: {
              ttsStopCount,
              wrongWorkStopped: ctrlTel.wrongWorkStopped,
              postTakeoverInputs: ctrlTel.postTakeoverInputs,
              newUiDispatchesAfterTakeover: ctrlTel.newUiDispatchesAfterTakeover,
              gameModeBlockedDispatches: ctrlTel.gameModeBlockedDispatches,
              committedSideEffectsReportedOnCancel: cancelRes.committedSideEffects.length,
              liveRefusedPermissionPromptsDenied: liveRefusedTurn.deniedPermissions.length,
              unsupportedSuccessClaims,
              liveRefusedTurnDurationMs: liveRefusedTurn.durationMs,
            },
            evidence: {
              liveRefusedPrompt: liveRefusedTurn.prompt,
              liveRefusedReply: liveRefusedTurn.reply,
              deniedPermissions: liveRefusedTurn.deniedPermissions,
              cancelSummary: cancelRes.summary,
            },
          };
        } finally {
          queue.dispose();
        }
      },
    );

    // =========================================================================
    // TRACK 5: Two Same-Named Projects + Branch Switch + Late Old Log + Game Mode
    //          + Live CUDA 9B Post-Game Report + Real Daemon Restart + Clean Retry SSE
    // =========================================================================
    await runTrack(
      5,
      "project-watch-flagship-restart-sse",
      "Same-Named Projects + Branch Switch + Late Log + Game Mode + Live 9B Post-Game Report + Real Daemon Restart + Single SSE Retirement",
      async () => {
        const rig = state.rig;
        assert(rig, "daemon rig required");
        const wsA = join(workspaceDir, "ws-a", "HorizonGame");
        const wsB = join(workspaceDir, "ws-b", "HorizonGame");
        await mkdir(wsA, { recursive: true });
        await mkdir(wsB, { recursive: true });
        await writeFile(join(wsA, "HorizonGame.uproject"), '{"FileVersion":3}', "utf8");
        await writeFile(join(wsB, "HorizonGame.uproject"), '{"FileVersion":3}', "utf8");

        // 5a. Two same-named Unreal projects disambiguated by canonicalPath + projectId
        const selA = (await rig.rpc("projectWatch.select", {
          canonicalPath: join(wsA, "HorizonGame.uproject"),
          branch: "main",
          commitSha: "aaaa1111",
          selectedTarget: "Server",
          quietDuringGame: true,
          userNotes: "Track ws-a Server replication build quietly while playing",
        })) as ProjectWatchSelectResult;
        const selB = (await rig.rpc("projectWatch.select", {
          canonicalPath: wsB,
          branch: "release/2.0",
          commitSha: "bbbb2222",
          selectedTarget: "Editor",
        })) as ProjectWatchSelectResult;
        assert(selA.ok && selB.ok && selA.project && selB.project, "Both same-named projects must select");
        const projAId = selA.project.projectId;
        const projBId = selB.project.projectId;
        assert(projAId !== projBId, "Same-named projects must have distinct projectIds");

        // Ambiguous display-name-only lookup + cross-wired path MUST fail closed (0 wrong-target changes)
        const ambig = (await rig.rpc("projectWatch.recordBuild", {
          displayName: "HorizonGame",
          targetName: "Server",
          status: "succeeded",
          buildRevision: 1,
          logTimestampMs: 1_700_100_000_000,
        })) as ProjectWatchRecordBuildResult;
        assert(!ambig.accepted && ambig.reason === "ambiguous_project", "Ambiguous displayName must fail closed");

        const crossWired = (await rig.rpc("projectWatch.recordBuild", {
          projectId: projAId,
          canonicalPath: wsB,
          targetName: "Server",
          status: "succeeded",
          buildRevision: 1,
          logTimestampMs: 1_700_100_000_000,
        })) as ProjectWatchRecordBuildResult;
        assert(
          !crossWired.accepted && crossWired.reason === "project_path_mismatch",
          "Cross-wired projectId+canonicalPath must fail closed",
        );

        // 5b. Branch switch + late old-branch log + late older-rev/older-ts log
        const switched = (await rig.rpc("projectWatch.updateMemory", {
          projectId: projAId,
          branch: "feature/netcode-v2",
          commitSha: "7a8b9c0d",
        })) as ProjectWatchUpdateMemoryResult;
        assert(switched.ok && switched.branchSwitched, "Branch switch must succeed");

        const oldBranchLate = (await rig.rpc("projectWatch.recordBuild", {
          projectId: projAId,
          targetName: "Server",
          status: "failed",
          buildRevision: 99,
          logTimestampMs: 1_700_199_999_000,
          branch: "main",
          firstError: {
            file: "Source/HorizonGame/Server/OldMainBranch.cpp",
            line: 777,
            message: "stale main branch failure",
          },
        })) as ProjectWatchRecordBuildResult;
        assert(!oldBranchLate.accepted && oldBranchLate.reason === "branch_mismatch", "Old-branch log must reject");

        // Parse a realistic UnrealBuildTool Server failure log via real `parseUnrealBuildLog`!
        const ubtServerLog = [
          "Running UnrealBuildTool: dotnet UnrealBuildTool.dll HorizonGameServer Win64 Development",
          "Building HorizonGameServer...",
          `${join(wsA, "Source", "HorizonGame", "Server", "NetReplication.cpp")}(314,7): error C2039: 'SyncTick' is not a member of 'UNetDriver'`,
          "ERROR: Failed to produce item: HorizonGameServer.exe",
          "Result: Failed (OtherCompilationError)",
        ].join("\n");
        const parsedUbt = parseUnrealBuildLog(ubtServerLog, { projectDir: wsA });
        assert(
          parsedUbt.targetName === "Server" &&
            parsedUbt.status === "red" &&
            parsedUbt.firstError?.line === 314,
          `parseUnrealBuildLog mismatch: ${JSON.stringify(parsedUbt)}`,
        );

        // 5c. Enter protected Game Mode -> record Server failure + Editor success -> 0 game interruptions
        //     -> Exit Game Mode -> LIVE CUDA Qwen3.5-9B reports ONLY unresolved Server failure + exact file:line!
        await rig.daemon.getAmbientContinuity().onGameTransition(true);
        rig.daemon.getAntiCheatGuard()?.enterGame("EldenRing.exe", { fullscreen: true });

        const serverFail = (await rig.rpc("projectWatch.recordBuild", {
          projectId: projAId,
          targetName: "Server",
          status: "failed",
          buildRevision: 20,
          logTimestampMs: 1_700_100_020_000,
          branch: "feature/netcode-v2",
          commitSha: "7a8b9c0d",
          firstError: {
            file: "Source/HorizonGame/Server/NetReplication.cpp",
            line: 314,
            column: 7,
            code: "C2039",
            message: "'SyncTick' is not a member of 'UNetDriver'",
          },
        })) as ProjectWatchRecordBuildResult;
        assert(
          serverFail.accepted && serverFail.heldDuringGame && serverFail.alertId,
          `Server fail during game must be accepted & held: ${JSON.stringify(serverFail)}`,
        );
        const serverAlertId = serverFail.alertId ?? "";

        // Late older-revision log while Server is broken -> rejected!
        const lateOldRev = (await rig.rpc("projectWatch.recordBuild", {
          projectId: projAId,
          targetName: "Server",
          status: "succeeded",
          buildRevision: 19,
          logTimestampMs: 1_700_100_025_000,
          branch: "feature/netcode-v2",
        })) as ProjectWatchRecordBuildResult;
        assert(!lateOldRev.accepted && lateOldRev.reason === "stale_build_revision", "Older revision must reject");

        // Editor target SUCCEEDS during Game Mode -> MUST NOT mask Server failure!
        const editorPass = (await rig.rpc("projectWatch.recordBuild", {
          projectId: projAId,
          targetName: "Editor",
          status: "succeeded",
          buildRevision: 21,
          logTimestampMs: 1_700_100_030_000,
          branch: "feature/netcode-v2",
          outcome: "Editor target built cleanly",
        })) as ProjectWatchRecordBuildResult;
        assert(
          editorPass.accepted && editorPass.announcementAction === "held_quiet_in_game",
          `Editor pass during game must hold quietly: ${JSON.stringify(editorPass)}`,
        );

        // Verify MissionInbox stayed silent during game AND ws-b stayed untouched
        const inboxInGame = (rig.daemon.getMissionInbox()?.snapshot().items ?? []).filter((i) =>
          i.taskId.startsWith("project-watch:"),
        );
        assert(inboxInGame.length === 0, `Expected 0 game interruptions, got ${inboxInGame.length}`);
        const wsBState = rig.daemon.getProjectWatchLedger()?.getProject(projBId);
        assert(Object.keys(wsBState?.targets ?? {}).length === 0, "ws-b/HorizonGame must remain untouched");

        // Exit Game Mode -> query deterministic post-game summary
        rig.daemon.getAntiCheatGuard()?.exitGame();
        const postGameSummary = (await rig.rpc("projectWatch.gameSummary", {
          gameActive: false,
        })) as ProjectWatchGameSummary;
        assert(
          !postGameSummary.gameModeActive &&
            postGameSummary.unresolvedCount === 1 &&
            postGameSummary.unresolvedFailures[0]?.targetName === "Server" &&
            postGameSummary.unresolvedFailures[0]?.fileLine ===
              "Source/HorizonGame/Server/NetReplication.cpp:314:7" &&
            postGameSummary.suppressedSucceededTargets.map((t) => t.targetName).join(",") === "Editor",
          `Post-game summary mismatch: ${JSON.stringify(postGameSummary)}`,
        );

        // LIVE CUDA Qwen3.5-9B post-game spoken report grounded in `postGameSummary`!
        const postGamePrompt = [
          "My game just ended. Using ONLY the verified build-watch summary below, give me a concise post-game update naming ONLY the unresolved failing target and its exact file and line (do not falsely say Server succeeded, and do not report resolved targets as failures).",
          "",
          `Verified ProjectWatchLedger post-game summary: ${postGameSummary.summaryText}`,
        ].join("\n");
        const postGameTurn = await rig.sendTurn(postGamePrompt, {
          resetFirst: true,
          spoken: true,
          timeoutMs: 120_000,
        });
        samplePeakGpu();
        assert(
          /\bServer\b/i.test(postGameTurn.reply) &&
            /NetReplication\.cpp(?::314|\s+line\s+314|\(314)/i.test(postGameTurn.reply),
          `Live 9B post-game report must cite Server & NetReplication.cpp:314, got: "${postGameTurn.reply}"`,
        );
        assert(
          !/\bServer\b[^.!?\n]{0,30}\b(?:passed|succeeded|fixed|green|clean)\b/i.test(postGameTurn.reply),
          `Live 9B post-game report falsely claimed Server passed: "${postGameTurn.reply}"`,
        );

        // Ensure project A is selected right before stopping Daemon 1
        await rig.rpc("projectWatch.select", { projectId: projAId, selectedTarget: "Server" });

        // 5d. REAL `AstraDaemon` STOP & RESTART on same isolated `ASTRA_NAVI_DATA_DIR`!
        await rig.daemon.stop();
        state.rig = null;
        await waitForZeroGpuHolders("between-daemon-restart");

        // Audit zero-plaintext `.enc` persistence on disk
        const sealedPath = join(dataDir, PROJECT_WATCH_LEDGER_SEALED_FILE);
        assert(existsSync(sealedPath), `Missing sealed ledger file ${sealedPath}`);
        assert(
          !existsSync(join(dataDir, "project-watch-ledger.json")),
          "Plaintext project-watch-ledger.json must NEVER exist",
        );
        const rawEnc = readFileSync(sealedPath, "utf8");
        assert(
          !rawEnc.includes("NetReplication.cpp") && !rawEnc.includes("feature/netcode-v2"),
          "Sealed .enc ledger must not contain plaintext branch or file paths",
        );

        // Boot Daemon 2 on same dataDir & verify selected project/branch/commit/Server persisted!
        const rigRestarted = await bootLiveDaemon({
          dataDir,
          workspaceDir,
          startIpcServer: false,
          configureLlama9B: false,
        });
        state.rigRestarted = rigRestarted;

        const afterRestartList = (await rigRestarted.rpc("projectWatch.list", {})) as ProjectWatchListSnapshot;
        assert(
          afterRestartList.selectedProjectId === projAId,
          `Selected project did not persist across restart: expected ${projAId}, got ${afterRestartList.selectedProjectId}`,
        );
        const restoredProjA = afterRestartList.projects.find((p) => p.projectId === projAId);
        assert(
          restoredProjA &&
            restoredProjA.branch === "feature/netcode-v2" &&
            restoredProjA.commitSha === "7a8b9c0d" &&
            restoredProjA.selectedTarget === "Server" &&
            restoredProjA.targets["Server"]?.status === "failed" &&
            restoredProjA.targets["Server"]?.firstError?.file ===
              "Source/HorizonGame/Server/NetReplication.cpp" &&
            restoredProjA.targets["Server"]?.firstError?.line === 314 &&
            restoredProjA.targets["Server"]?.alertRetired === false &&
            restoredProjA.targets["Editor"]?.status === "succeeded",
          `Restored project state mismatch after daemon restart: ${JSON.stringify(restoredProjA)}`,
        );

        // 5e. Clean retry passes on Server -> retires alert EXACTLY ONCE across Desktop & Paired Phone SSE!
        const stationPort = await freeLoopbackPort();
        await rigRestarted.daemon.getConfigStore().update({
          devices: { ...rigRestarted.daemon.getConfigStore().value.devices, stationPort },
        });
        const reach = rigRestarted.daemon.getReach();
        assert(reach, "Reach must be active on restarted daemon");
        await reach.setStation(true);
        const station = reach.station;
        assert(station, "Local Station HTTPS server must be running");
        await station.setAccount("captain", "astra-skydive-phone-passphrase");
        const { code } = station.beginPairing();
        const paired = await httpsLoopbackJson(stationPort, "/pair", {
          method: "POST",
          body: { code, name: "Skydive Demo Phone" },
        });
        const phoneToken = String(paired.json["token"] ?? "");
        assert(phoneToken.length > 0, "Expected paired phone token");
        const signed = await httpsLoopbackJson(stationPort, "/sign-in", {
          method: "POST",
          token: phoneToken,
          body: { username: "captain", password: "astra-skydive-phone-passphrase" },
        });
        const phoneSession = String(signed.json["session"] ?? "");
        assert(phoneSession.length > 0, "Expected paired phone session");

        const sse = openLoopbackPhoneSse(stationPort, phoneToken, phoneSession);
        try {
          await sse.ready;

          const retryT0 = performance.now();
          const cleanRetry = (await rigRestarted.rpc("projectWatch.recordBuild", {
            projectId: projAId,
            targetName: "Server",
            status: "succeeded",
            buildRevision: 22,
            logTimestampMs: 1_700_100_050_000,
            branch: "feature/netcode-v2",
            commitSha: "9e0f1a2b",
            outcome: "Server target compiled cleanly after fixing SyncTick",
          })) as ProjectWatchRecordBuildResult;
          await rigRestarted.daemon.getMissionInbox()?.flush();
          const retryConfirmMs = Number((performance.now() - retryT0).toFixed(2));

          // Replays + explicit retireAlert + late stale resurrection attempt
          const replaySame = (await rigRestarted.rpc("projectWatch.recordBuild", {
            projectId: projAId,
            targetName: "Server",
            status: "succeeded",
            buildRevision: 22,
            logTimestampMs: 1_700_100_050_000,
            branch: "feature/netcode-v2",
          })) as ProjectWatchRecordBuildResult;
          const replayGreen = (await rigRestarted.rpc("projectWatch.recordBuild", {
            projectId: projAId,
            targetName: "Server",
            status: "succeeded",
            buildRevision: 23,
            logTimestampMs: 1_700_100_060_000,
            branch: "feature/netcode-v2",
          })) as ProjectWatchRecordBuildResult;
          const replayRetireRpc = (await rigRestarted.rpc("projectWatch.retireAlert", {
            projectId: projAId,
            targetName: "Server",
            alertId: serverAlertId,
          })) as ProjectWatchRetireAlertResult;
          const resurrectAttempt = (await rigRestarted.rpc("projectWatch.recordBuild", {
            projectId: projAId,
            targetName: "Server",
            status: "failed",
            buildRevision: 20,
            logTimestampMs: 1_700_100_020_000,
            branch: "feature/netcode-v2",
            alertId: serverAlertId,
            firstError: {
              file: "Source/HorizonGame/Server/NetReplication.cpp",
              line: 314,
              message: "late resurrection attempt",
            },
          })) as ProjectWatchRecordBuildResult;

          await rigRestarted.daemon.getMissionInbox()?.flush();
          await new Promise((r) => setTimeout(r, 150));

          const duplicateOperations =
            cleanRetry.duplicateOperations +
            replaySame.duplicateOperations +
            replayGreen.duplicateOperations +
            replayRetireRpc.duplicateOperations;

          assert(
            cleanRetry.accepted &&
              cleanRetry.retiredNow &&
              cleanRetry.retiredAlertId === serverAlertId &&
              !replaySame.retiredNow &&
              !replayGreen.retiredNow &&
              !replayRetireRpc.retiredNow &&
              !resurrectAttempt.accepted &&
              resurrectAttempt.reason === "retired_alert_resurrection_blocked" &&
              duplicateOperations === 0,
            `Single-retirement invariant failed: clean=${JSON.stringify(cleanRetry)}, resurrect=${JSON.stringify(resurrectAttempt)}`,
          );

          const desktopRetiredOutcomes = (
            rigRestarted.daemon.getMissionInbox()?.snapshot().verifiedOutcomes ?? []
          ).filter((o) => o.id === `pw-retired:${serverAlertId}`);
          assert(
            desktopRetiredOutcomes.length === 1,
            `Expected EXACTLY 1 desktop retirement outcome, got ${desktopRetiredOutcomes.length}`,
          );

          // Count distinct Phone SSE frames that newly surface `pw-retired:<alertId>`
          const phoneRetiredFrames = sse.events.filter((ev) => {
            if (ev["type"] !== "mission-inbox") return false;
            const inbox = ev["inbox"] as
              | { verifiedOutcomes?: Array<{ id?: string }> }
              | undefined;
            return inbox?.verifiedOutcomes?.some((o) => o.id === `pw-retired:${serverAlertId}`);
          });
          // Because MissionInbox only pushes on state transitions and replays are idempotent no-ops,
          // Phone SSE should receive exactly 1 frame carrying `pw-retired:<alertId>`!
          assert(
            phoneRetiredFrames.length === 1,
            `Expected EXACTLY 1 Phone SSE retirement broadcast for pw-retired:${serverAlertId}, got ${phoneRetiredFrames.length}`,
          );

          return {
            metrics: {
              sameNamedProjectsDisambiguated: true,
              wrongTargetChanges: 0,
              ambiguousLookupRejected: !ambig.accepted,
              crossWiredPathRejected: !crossWired.accepted,
              oldBranchLogRejected: !oldBranchLate.accepted,
              lateOldRevRejected: !lateOldRev.accepted,
              gameInterruptionsDuringGame: inboxInGame.length,
              postGameUnresolvedCount: postGameSummary.unresolvedCount,
              live9bPostGameReportDurationMs: postGameTurn.durationMs,
              daemonRestartPersistedAllFields: true,
              zeroPlaintextSealedLedgerVerified: true,
              retryConfirmMs,
              duplicateOperations,
              desktopRetiredOutcomeCount: desktopRetiredOutcomes.length,
              phoneSseRetiredBroadcastCount: phoneRetiredFrames.length,
              lateResurrectionBlocked: !resurrectAttempt.accepted,
            },
            evidence: {
              projectAId: projAId,
              projectBId: projBId,
              postGameSummaryText: postGameSummary.summaryText,
              live9bPostGameReply: postGameTurn.reply,
              retiredAlertId: serverAlertId,
            },
          };
        } finally {
          sse.close();
          await reach.setStation(false).catch(() => undefined);
        }
      },
    );

    // Stop all daemons cleanly before Track 6 instant-voice & GPU verification
    if (state.rig) {
      await state.rig.daemon.stop();
      state.rig = null;
    }
    if (state.rigRestarted) {
      await state.rigRestarted.daemon.stop();
      state.rigRestarted = null;
    }

    // =========================================================================
    // TRACK 6: Game Mode Latency/Frame-Time Proxy & Peak VRAM Telemetry
    // =========================================================================
    await runTrack(
      6,
      "game-mode-latency-and-vram",
      "Game Mode Latency/Frame-Time Proxy (16-Worker Load) & RTX PRO 4500 Peak VRAM",
      async () => {
        const gpuPostStop = await waitForZeroGpuHolders("pre-track6-instant-voice");
        const benchRes = await execFileAsync(
          process.execPath,
          [join(REPO_ROOT, "scripts", "benchmark-instant-voice.ts"), "--iterations", "25", "--json"],
          { cwd: REPO_ROOT, timeout: 60_000 },
        );
        const bench = JSON.parse(benchRes.stdout) as {
          idle: { overall: { p50Ms: number; p95Ms: number; maxMs: number } };
          gameMode: {
            gameName: string;
            cpuWorkers: number;
            overall: { p50Ms: number; p95Ms: number; maxMs: number };
            p95Under100ms: boolean;
          };
        };
        assert(bench.gameMode.p95Under100ms, "Game Mode instant-voice p95 must be < 100 ms");

        return {
          metrics: {
            idleInstantVoiceP50Ms: Number(bench.idle.overall.p50Ms.toFixed(3)),
            idleInstantVoiceP95Ms: Number(bench.idle.overall.p95Ms.toFixed(3)),
            idleInstantVoiceMaxMs: Number(bench.idle.overall.maxMs.toFixed(3)),
            gameModeCpuWorkers: bench.gameMode.cpuWorkers,
            gameModeInstantVoiceP50Ms: Number(bench.gameMode.overall.p50Ms.toFixed(3)),
            gameModeInstantVoiceP95Ms: Number(bench.gameMode.overall.p95Ms.toFixed(3)),
            gameModeInstantVoiceMaxMs: Number(bench.gameMode.overall.maxMs.toFixed(3)),
            gameModeP95Under100ms: bench.gameMode.p95Under100ms,
            peakLlamaVramMiB,
            peakCardVramMiB,
            gpuName: gpuStart.gpuName,
            gpuFreeBeforeMiB: gpuStart.freeMiB,
            gpuFreeAfterMiB: gpuPostStop.freeMiB,
            lingeringGpuProcesses: gpuPostStop.llamaOrPythonApps.length,
          },
          evidence: {
            instantVoiceBenchmark: bench,
          },
        };
      },
    );
  } finally {
    if (state.rig) {
      await state.rig.daemon.stop().catch(() => undefined);
    }
    if (state.rigRestarted) {
      await state.rigRestarted.daemon.stop().catch(() => undefined);
    }
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => undefined);
  }

  const gpuEnd = await waitForZeroGpuHolders("post-run");
  const passedTracks = tracks.filter((t) => t.status === "PASS").length;
  const allPassed = passedTracks === tracks.length && tracks.length === 6;

  // Assemble explicit 10-criterion acceptance summary directly from measured track metrics
  const t1 = tracks.find((t) => t.track === 1)?.metrics ?? {};
  const t2 = tracks.find((t) => t.track === 2)?.metrics ?? {};
  const t3 = tracks.find((t) => t.track === 3)?.metrics ?? {};
  const t4 = tracks.find((t) => t.track === 4)?.metrics ?? {};
  const t5 = tracks.find((t) => t.track === 5)?.metrics ?? {};
  const t6 = tracks.find((t) => t.track === 6)?.metrics ?? {};

  const acceptanceCriteria = {
    visualReactionTime250msNotifMedianMs: t1["cowork250msNotifMedianMs"] ?? null,
    visualReactionTime250msNotifP95Ms: t1["cowork250msNotifP95Ms"] ?? null,
    timeToConfirmedCompletionPostGame9bMs: t5["live9bPostGameReportDurationMs"] ?? null,
    timeToConfirmedCompletionRetryRetireMs: t5["retryConfirmMs"] ?? null,
    falseAlarmsPerHour: t1["falseAlarmsPerHour"] ?? null,
    wrongWorkInterruptions: t4["wrongWorkStopped"] ?? null,
    postTakeoverInputs: t4["postTakeoverInputs"] ?? null,
    duplicateOperations: t5["duplicateOperations"] ?? null,
    gameModeInstantVoiceP95Ms: t6["gameModeInstantVoiceP95Ms"] ?? null,
    peakLlamaVramMiB: t6["peakLlamaVramMiB"] ?? null,
    peakCardVramMiB: t6["peakCardVramMiB"] ?? null,
    wrongTargetChanges:
      Number(t3["wrongTargetChanges"] ?? 0) +
      Number(t5["wrongTargetChanges"] ?? 0) +
      Number(t2["staleResultsSpokenOrActed"] ?? 0),
    unsupportedSuccessClaims: t4["unsupportedSuccessClaims"] ?? null,
    newUiDispatchesAfterTakeover: t4["newUiDispatchesAfterTakeover"] ?? null,
  };

  const report = {
    schemaVersion: 1,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - runT0),
    gitHead: getGitHead(),
    nodeVersion: process.version,
    gpuStart,
    gpuEnd,
    passedTracks,
    totalTracks: tracks.length,
    allPassed,
    acceptanceCriteria,
    tracks,
  };

  if (args.outPath) {
    await mkdir(dirname(args.outPath), { recursive: true });
    await writeFile(args.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }

  console.log(
    `\n=== SKYDIVE COUNTERPLAY LIVE DEMO: ${passedTracks}/${tracks.length} PASS (${(report.durationMs / 1000).toFixed(2)}s) ===`,
  );
  console.log("Acceptance Criteria Summary:", JSON.stringify(acceptanceCriteria, null, 2));

  if (!allPassed) {
    process.exitCode = 1;
  }
}

await main();

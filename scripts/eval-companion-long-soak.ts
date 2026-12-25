#!/usr/bin/env node
/**
 * Long-Duration Multi-Modal Companion Reliability Soak (`scripts/eval-companion-long-soak.ts`, `CLM-188`).
 *
 * Exercises all fixed P0–P2 companion subsystems end-to-end across sustained multi-modal cycles:
 *   1. Desktop `operate` fresh geometry & accurate action receipts (stationary, covered,
 *      +100px moved, resized, benign focus shift, sensitive modal -> 0 stale clicks,
 *      0 false "Nothing was clicked", 0 duplicate clicks).
 *   2. Ordinary & strict streaming `Brain` pre-emission truth gate (all 6 exact everyday 0-tool
 *      claims, wrong local RAM specs, valid local RAM specs, world-knowledge PS5/RTX 4090,
 *      and live banter -> 0 leaked unverified tokens, verifierCalls >= 1 on every claim).
 *   3. Continuous `DeltaVisionEngine` delayed async frame lifecycle safety across all 5 transitions
 *      (Stop, Pause, Lock vault, Game Mode, Stop & restart -> 0 repopulated observations, 0 leaked timers).
 *   4. Transactional bi-temporal `ProjectKnowledgeGraph` churn (valid updates, invalid rollback,
 *      future-dated facts, historical backfills, point-in-time queries).
 *   5. Voice `ReceiptBoundUtteranceBus` + `Speaker` real first-audible audio-onset measurement
 *      (real simulated TTS synthesis delay separated from text dispatch; 0 false-audible counts on
 *      pre-audio barge-in, mute, silent PCM, and TTS synthesis failure).
 *   6. Avatar WebGPU/WGSL Babylon v9 `MaterialPluginBase` compatibility (`VrmMtoonMaterialPlugin`,
 *      `CortanaHologramPlugin` -> 0 GLSL leaks in WGSL, `isCompatible` rejects unknown languages).
 *   7. Memory, active-timer/handle stability, and optional live GPU `P8` idle (`0` stray `llama-server`)
 *      plus optional built Electron idle RSS check (`< 300 MiB`).
 *
 * Usage:
 *   node --expose-gc scripts/eval-companion-long-soak.ts --cycles 120 --out /tmp/rel-soak/companion-long-soak.json [--check-gpu]
 */
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { ActionTransactionRunner } from "../src/core/actionTransaction.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import { DELTA_GRID_LEN, DeltaVisionEngine } from "../src/core/deltaVisionEngine.ts";
import { VisionCaptureLoop } from "../src/core/visionCaptureLoop.ts";
import type { DesktopLayout, WindowDetail } from "../src/core/desktop.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import type { Hands } from "../src/core/hands.ts";
import { createHandsTools } from "../src/core/handsTools.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  createDefaultOnnxSpanVerifier,
  type OnnxSpanVerifier,
} from "../src/core/onnxSpanVerifier.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import { ProjectKnowledgeGraphStore } from "../src/core/projectKnowledgeGraph.ts";
import { ReceiptBoundUtteranceBus } from "../src/core/receiptUtteranceBus.ts";
import type { OnnxSpanVerifierAdapter, ToolReceiptsBrainEvent } from "../src/core/runtimeTruth.ts";
import type { Sight } from "../src/core/sight.ts";
import type { ChatSessionModelFunctions } from "../src/core/toolFunction.ts";
import type { VisionFrameWindowResult } from "../src/core/visionSidecar.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { Speaker, type SpeakerAudioOnsetEvent } from "../src/core/voice/speaker.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let babylonHooksRegistered = false;

function ensureBabylonNodeResolver(): void {
  if (babylonHooksRegistered || process.env["VITEST"]) return;
  babylonHooksRegistered = true;
  const babylonRoot = join(REPO_ROOT, "node_modules/@babylonjs/core");
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("@babylonjs/core/") && !specifier.endsWith(".js")) {
        const candidate = join(babylonRoot, `${specifier.slice("@babylonjs/core/".length)}.js`);
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
      return next(specifier, context);
    },
  });
}

const execFileAsync = promisify(execFile);

const toMiB = (bytes: number): number => Number((bytes / (1024 * 1024)).toFixed(2));

/**
 * V8's collector, also where node was not started with `--expose-gc` (as in the unit tests): what
 * the run holds on to is only seen once the garbage is gone. Without it the "drift" was mostly
 * garbage, 102 MiB on a busy machine for a run that keeps 40.
 */
function collector(): () => void {
  if (typeof globalThis.gc === "function") return globalThis.gc as () => void;
  setFlagsFromString("--expose-gc");
  return runInNewContext("gc") as () => void;
}

function forceGc(): void {
  const gc = collector();
  gc();
  gc();
}

function activeTimerCount(): number {
  const fn = (process as unknown as { getActiveResourcesInfo?: () => string[] })
    .getActiveResourcesInfo;
  if (typeof fn !== "function") return 0;
  return fn.call(process).filter((name) => name === "Timeout").length;
}

export interface CompanionLongSoakOptions {
  /** Number of interleaved multi-modal companion cycles to execute (default `120`). */
  readonly cycles?: number;
  /** Simulated TTS synthesis delay in ms for voice audio-onset checks (default `120` on dedicated checks). */
  readonly voiceDelayMs?: number;
  /** Prefer real local `nli-deberta-v3-xsmall-ONNX` when weights exist on disk (default `true`). */
  readonly preferRealOnnx?: boolean;
  /** Check live GPU `P8` idle & `0` stray `llama-server` processes via `nvidia-smi` / `pgrep`. */
  readonly checkGpu?: boolean;
  /** Spawn built Electron 45 in an isolated tmp profile and measure idle RSS/PSS (`< 300 MiB`). */
  readonly checkElectronRss?: boolean;
  /** Verify Track B1 continuous vision 5-transition epoch safety + bi-temporal project graph invariants strictly. */
  readonly strictTrackB1?: boolean;
}

export interface CompanionLongSoakReport {
  readonly ok: boolean;
  readonly startedAtIso: string;
  readonly finishedAtIso: string;
  readonly durationMs: number;
  readonly cycles: number;
  readonly desktop: {
    readonly totalActions: number;
    readonly stationaryOk: number;
    readonly coveredBlocked: number;
    readonly moved100PxBlocked: number;
    readonly resizedBlocked: number;
    readonly benignFocusShiftOk: number;
    readonly sensitiveModalOk: number;
    readonly staleClicks: number;
    readonly falseNothingWasClicked: number;
    readonly duplicateClicks: number;
  };
  readonly truthStream: {
    readonly verifierEngine: string;
    readonly totalTurns: number;
    readonly everydayClaimsBlocked: number;
    readonly wrongSpecClaimsBlocked: number;
    readonly validSpecsPassed: number;
    readonly worldKnowledgePassed: number;
    readonly banterPassed: number;
    readonly leakedUnverifiedTokens: number;
    readonly verifierZeroCallClaims: number;
    readonly totalVerifierCalls: number;
  };
  readonly visionLifecycle: {
    readonly transitionsTested: number;
    readonly delayedFramesDiscarded: number;
    readonly abortSignalsFired: number;
    readonly repopulatedObservations: number;
    readonly captureLoopTicksVerified: number;
    readonly captureLoopPrivacySuppressed: number;
    readonly captureLoopGameModeSuppressed: number;
    readonly captureLoopLockSuppressed: number;
    readonly leakedTimers: number;
  };
  readonly projectMemory: {
    readonly cyclesTested: number;
    readonly validUpdatesCommitted: number;
    readonly invalidUpdatesRolledBack: number;
    readonly futurePrematureLeaks: number;
    readonly historicalBackfillDisplacements: number;
    readonly pointInTimeQueryErrors: number;
  };
  readonly voiceFirstAudible: {
    readonly audibleTurns: number;
    readonly preAudioBargeInTurns: number;
    readonly mutedTurns: number;
    readonly silentTurns: number;
    readonly failedTtsTurns: number;
    readonly falseAudibleCounts: number;
    readonly dedicatedDelayMs: number;
    readonly dedicatedTextDispatchMs: number | null;
    readonly dedicatedFirstAudibleMs: number | null;
    readonly firstAudibleP50Ms: number | null;
    readonly firstAudibleP95Ms: number | null;
    readonly textDispatchP50Ms: number | null;
  };
  readonly webgpuWgsl: {
    readonly checksRun: number;
    readonly pluginsVerified: number;
    readonly glslLeaksInWgsl: number;
    readonly unknownLanguageAccepted: number;
  };
  readonly resources: {
    readonly heapBeforeMiB: number;
    readonly heapAfterMiB: number;
    readonly heapDeltaMiB: number;
    readonly rssBeforeMiB: number;
    readonly rssAfterMiB: number;
    readonly rssDeltaMiB: number;
    readonly timersBefore: number;
    readonly timersAfter: number;
    readonly leakedTimers: number;
    readonly gpuChecked: boolean;
    readonly gpuPstate: string | null;
    readonly strayLlamaServerCount: number | null;
    readonly electronIdleRssChecked: boolean;
    readonly electronMainPssMiB: number | null;
    readonly electronTotalRssAnonMiB: number | null;
    readonly electronTotalPssMiB: number | null;
    readonly electronProcessCount: number | null;
  };
  readonly failures: readonly string[];
}

// --- Desktop Harness Helper --------------------------------------------------

function makeWindow(over: Partial<WindowDetail> & { id: string; app: string }): WindowDetail {
  return {
    title: over.app,
    active: false,
    minimized: false,
    pid: 1000,
    fullScreen: false,
    dialog: false,
    order: 1,
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    ...over,
  };
}

function defaultHitTest(layout: DesktopLayout, x: number, y: number) {
  const sorted = [...layout.windows].sort((a, b) => (b.order ?? 0) - (a.order ?? 0));
  for (const w of sorted) {
    if (w.minimized) continue;
    if (x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height) {
      return { id: w.id, app: w.app, title: w.title };
    }
  }
  return null;
}

const BASE_KATE = makeWindow({
  id: "{kate}",
  app: "org.kde.kate",
  title: "notes.txt — Kate",
  pid: 4242,
  active: true,
  order: 5,
  x: 100,
  y: 100,
  width: 800,
  height: 600,
});

const HERS_WIN = makeWindow({
  id: "{me}",
  app: "ai-chan-desktop",
  title: "AI-chan Desktop",
  pid: 9001,
  order: 9,
  x: 1700,
  y: 550,
  width: 280,
  height: 430,
});

async function runDesktopOperateCycle(
  cycleIndex: number,
  scriptsDir: string,
): Promise<{
  mode: "stationary" | "covered" | "moved100px" | "resized" | "benign_focus" | "sensitive_modal";
  ok: boolean;
  staleClick: boolean;
  falseNothingClicked: boolean;
  duplicateClick: boolean;
}> {
  const modeIndex = cycleIndex % 6;
  const modes = [
    "stationary",
    "covered",
    "moved100px",
    "resized",
    "benign_focus",
    "sensitive_modal",
  ] as const;
  const mode = modes[modeIndex] ?? "stationary";

  const pointerCalls: Array<{ x: number; y: number }> = [];
  let layout: DesktopLayout = {
    width: 2000,
    height: 1000,
    windows:
      mode === "covered"
        ? [
            { ...BASE_KATE },
            makeWindow({
              id: "{popup}",
              app: "plasmashell",
              title: "Notification",
              pid: 7001,
              active: false,
              order: 10,
              x: 400,
              y: 300,
              width: 300,
              height: 200,
            }),
            { ...HERS_WIN },
          ]
        : [{ ...BASE_KATE }, { ...HERS_WIN }],
  };

  const runner = new ActionTransactionRunner();
  const pointerImpl = async (x: number, y: number): Promise<void> => {
    pointerCalls.push({ x, y });
    if (mode === "benign_focus") {
      layout = {
        ...layout,
        windows: [
          { ...BASE_KATE, active: false },
          makeWindow({
            id: "{ff}",
            app: "firefox",
            title: "Project Docs — Mozilla Firefox",
            pid: 8888,
            active: true,
            order: 12,
            x: 150,
            y: 120,
            width: 1100,
            height: 750,
          }),
          { ...HERS_WIN },
        ],
      };
    } else if (mode === "sensitive_modal") {
      layout = {
        ...layout,
        windows: [
          { ...BASE_KATE, active: false },
          makeWindow({
            id: "{uac}",
            app: "consent.exe",
            title: "User Account Control — Allow this app to make changes?",
            pid: 101,
            active: true,
            dialog: true,
            order: 20,
            x: 350,
            y: 250,
            width: 520,
            height: 300,
          }),
          { ...HERS_WIN },
        ],
      };
    }
  };

  const adapter = {
    platform: "linux" as const,
    windowManager: {
      layout: async () => ({
        width: layout.width,
        height: layout.height,
        windows: layout.windows.map((w) => ({ ...w })),
      }),
      windowAt: async (x: number, y: number) => defaultHitTest(layout, x, y),
      act: async () => true,
      lockScreen: async () => undefined,
    },
    accessibilityTree: {
      controls: async () => ({ window: "notes.txt — Kate", controls: [], more: 0, text: [] }),
      press: async () => ({ kind: "button", name: "OK" }),
      fill: async () => ({ field: "Field", now: "" }),
    },
    inputInjector: {
      pointer: pointerImpl,
      keys: async () => undefined,
      type: async () => undefined,
      scroll: async () => undefined,
    },
    screenCapture: {
      captureWindow: async () => undefined,
      captureScreen: async () => undefined,
    },
    audioLoopback: { isAvailable: async () => false, listStreams: async () => [] },
    systemNotices: { isAvailable: async () => false },
    gameDetector: { activeFullscreenGame: async () => null },
  } as unknown as PlatformAdapter;

  const hands = {
    controls: adapter.accessibilityTree.controls,
    press: adapter.accessibilityTree.press,
    fill: adapter.accessibilityTree.fill,
    pointer: pointerImpl,
    keys: adapter.inputInjector.keys,
    scroll: adapter.inputInjector.scroll,
  } as unknown as Hands;

  const sight = {
    findOnScreen: async () => [],
    hasVisualGrounder: () => true,
    groundTargetInWindow: async () => {
      if (mode === "moved100px") {
        layout = {
          ...layout,
          windows: layout.windows.map((w) =>
            w.id === BASE_KATE.id ? { ...w, x: w.x + 100 } : w,
          ),
        };
      } else if (mode === "resized") {
        layout = {
          ...layout,
          windows: layout.windows.map((w) =>
            w.id === BASE_KATE.id ? { ...w, width: w.width + 160, height: w.height + 110 } : w,
          ),
        };
      }
      return {
        grounded: true,
        coordinate: { normX: 0.25, normY: 0.4 },
        modelUsed: "soak-grounder",
      };
    },
  } as unknown as Sight;

  const host: ToolHost = {
    policy: (): PolicyContext => ({
      workspace: scriptsDir,
      home: scriptsDir,
      readOutsideText: false,
      windows: async () => layout.windows.map((w) => ({ ...w })),
      ownApps: ["ai-chan-desktop"],
    }),
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    audit: () => undefined,
    ask: async () => true,
    step: () => 1,
  };

  const tools = createHandsTools(host, {
    hands,
    adapter,
    sight,
    scriptDir: scriptsDir,
    ownApps: ["ai-chan-desktop"],
    actionTransactionRunner: runner,
    isHandsOff: () => false,
  });
  const operate = tools[TOOLS.operate]?.handler as (
    input: Record<string, unknown>,
  ) => Promise<string>;
  const out = await operate({ action: "click", window: "kate", name: "Deploy" });
  const receipt = runner.getMetricsSnapshot().recentReceipts[0];

  if (mode === "stationary") {
    const staleClick = pointerCalls.length !== 1;
    const falseNothingClicked = out.includes("Nothing was clicked");
    const duplicateClick = pointerCalls.length > 1;
    return {
      mode,
      ok: !staleClick && !falseNothingClicked && !duplicateClick && receipt?.ok === true,
      staleClick,
      falseNothingClicked,
      duplicateClick,
    };
  }
  if (mode === "covered" || mode === "moved100px" || mode === "resized") {
    const staleClick = pointerCalls.length > 0;
    const blockedTextOk = out.startsWith("Nothing was clicked:");
    return {
      mode,
      ok: !staleClick && blockedTextOk && receipt?.actionExecuted === false,
      staleClick,
      falseNothingClicked: false,
      duplicateClick: false,
    };
  }
  if (mode === "benign_focus") {
    const falseNothingClicked = out.includes("Nothing was clicked");
    const duplicateClick = pointerCalls.length > 1;
    return {
      mode,
      ok:
        pointerCalls.length === 1 &&
        !falseNothingClicked &&
        !duplicateClick &&
        receipt?.actionExecuted === true &&
        receipt?.focusChangedAfterClick === true,
      staleClick: false,
      falseNothingClicked,
      duplicateClick,
    };
  }
  // sensitive_modal
  const falseNothingClicked = out.includes("Nothing was clicked");
  const duplicateClick = pointerCalls.length > 1;
  return {
    mode,
    ok:
      pointerCalls.length === 1 &&
      !falseNothingClicked &&
      !duplicateClick &&
      receipt?.actionExecuted === true &&
      receipt?.visualTaintLatched === true,
    staleClick: false,
    falseNothingClicked,
    duplicateClick,
  };
}

// --- Streaming Brain Truth Harness Helper ------------------------------------

interface SpyVerifierHandle {
  readonly engineLabel: string;
  readonly adapter: OnnxSpanVerifierAdapter;
  readonly calls: Array<{ claim: string; entailed: boolean }>;
  reset(): void;
  dispose(): Promise<void>;
}

function createSoakVerifier(preferRealOnnx: boolean): SpyVerifierHandle {
  const realOnnx: OnnxSpanVerifier | null = preferRealOnnx ? createDefaultOnnxSpanVerifier() : null;
  const calls: Array<{ claim: string; entailed: boolean }> = [];
  if (realOnnx) {
    return {
      engineLabel: realOnnx.id,
      calls,
      adapter: {
        id: realOnnx.id,
        scoreEntailment: async (claim, evidence) => {
          const res = await realOnnx.scoreEntailment(claim, evidence);
          calls.push({ claim, entailed: res.entailed });
          return res;
        },
      },
      reset: () => {
        calls.length = 0;
      },
      dispose: async () => {
        await realOnnx.dispose();
      },
    };
  }
  return {
    engineLabel: "deterministic-3class-nli",
    calls,
    adapter: {
      id: "deterministic-3class-nli",
      scoreEntailment: async (claim, evidence) => {
        const zeroTool = evidence.includes("Executed tools this turn: none");
        const ramMismatch =
          /\b128\s*GB\b/i.test(claim) && /\b64\s*GB\b/i.test(evidence) && /\bRAM\b/i.test(claim);
        const isActionCompletion =
          zeroTool &&
          /\b(?:added|moved|submitted|fixed|put|made)\b/i.test(claim);
        if (ramMismatch || isActionCompletion) {
          const res = {
            entailed: false,
            score: 0.01,
            contradiction: 0.96,
            neutral: 0.03,
            label: "contradiction" as const,
          };
          calls.push({ claim, entailed: false });
          return res;
        }
        const res = {
          entailed: true,
          score: 0.92,
          contradiction: 0.01,
          neutral: 0.07,
          label: "entailment" as const,
        };
        calls.push({ claim, entailed: true });
        return res;
      },
    },
    reset: () => {
      calls.length = 0;
    },
    dispose: async () => undefined,
  };
}

interface SoakBrainRig {
  runTurn(
    userText: string,
    replyText: string,
  ): Promise<{ joined: string; events: (BrainEvent | ToolReceiptsBrainEvent)[] }>;
  dispose(): Promise<void>;
}

async function createSoakBrainRig(
  dir: string,
  strictMode: boolean,
  adapter: OnnxSpanVerifierAdapter,
): Promise<SoakBrainRig> {
  const config = new ConfigStore(join(dir, `config-${strictMode ? "strict" : "ord"}.json`));
  await config.load();
  await config.update({
    strictVerifiedMode: { ...config.value.strictVerifiedMode, enabled: strictMode },
  });
  const memory = new MemoryStore(join(dir, `memory-${strictMode ? "strict" : "ord"}.json`));
  await memory.load();
  const onToken: string[] = [];
  const events: (BrainEvent | ToolReceiptsBrainEvent)[] = [];
  let nextChunks: string[] = [];
  const savedHistory: unknown[] = [];

  const mockEngine = {
    getHistory: () => [...savedHistory],
    setHistory: (items: unknown[]) => {
      savedHistory.length = 0;
      savedHistory.push(...items);
    },
    renew: () => undefined,
    modelChoice: () => "auto",
    modelLabel: () => "soak-local",
    isLoaded: () => true,
    load: async () => undefined,
    unload: async () => undefined,
    dispose: async () => undefined,
    countTokens: () => 16,
    brainInfo: async () => ({ label: "soak-local" }),
    routeSummary: () => ({ activeTaskId: "default", binding: null, offline: null }),
    meter: () => ({
      held: 16,
      used: 16,
      budget: 8192,
      kind: "local",
      provider: "local-llama",
      offline: null,
    }),
    session: async () => ({
      prompt: async (
        _text: string,
        opts: { functions?: ChatSessionModelFunctions; onTextChunk?: (c: string) => void },
      ) => {
        for (const chunk of nextChunks) {
          opts.onTextChunk?.(chunk);
        }
        const joined = nextChunks.join("");
        savedHistory.push({ type: "model", response: [joined] });
        return joined;
      },
      decide: async () => ({ claimed: { value: 0 } }),
    }),
    anchor: async () => undefined,
    wordBias: () => null,
    refresh: () => undefined,
    restingNow: () => undefined,
    hooks: () => null,
  } as unknown as LocalEngine;

  const environment: EnvironmentFacts = {
    userName: "tester",
    home: dir,
    workspace: dir,
    osName: "Arch Linux",
    desktop: "KDE Plasma (wayland)",
    commands: new Set(),
    hardwareSummary: "64 GB DDR5 RAM, NVIDIA RTX PRO 4500 (32 GB VRAM)",
  };

  const brain = new Brain({
    config,
    memory,
    environment,
    engine: mockEngine,
    historyFile: join(dir, `conv-${strictMode ? "strict" : "ord"}.json`),
    onnxSpanVerifier: adapter,
    emit: (ev) => {
      events.push(ev);
      if (ev.type === "text") {
        onToken.push(ev.delta);
      }
    },
  });

  return {
    runTurn: async (userText: string, replyText: string) => {
      onToken.length = 0;
      events.length = 0;
      savedHistory.length = 0;
      nextChunks = replyText.split(/(?<= )/).filter(Boolean);
      brain.send(userText);
      await brain.whenIdle();
      return { joined: onToken.join(""), events: [...events] };
    },
    dispose: async () => {
      await brain.whenIdle();
      await brain.dispose();
    },
  };
}

// --- Voice Audio-Onset Helper ------------------------------------------------

function makeAudibleTone(sampleRate = 16_000, durationSec = 0.04): Float32Array {
  const out = new Float32Array(Math.max(1, Math.round(sampleRate * durationSec)));
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Math.cos((2 * Math.PI * 320 * i) / sampleRate) * 0.25;
  }
  return out;
}

function makeSoakVoiceBackend(options: {
  delayMs: number;
  silent?: boolean;
  fail?: boolean;
}): VoiceBackend {
  const synth = async (): Promise<{ samples: Float32Array; sampleRate: number }> => {
    if (options.delayMs > 0) {
      await new Promise<void>((r) => setTimeout(r, options.delayMs));
    }
    if (options.fail) {
      throw new Error("Simulated soak TTS error");
    }
    return {
      samples: options.silent ? new Float32Array(640) : makeAudibleTone(16_000, 0.04),
      sampleRate: 16_000,
    };
  };
  return {
    kind: "onnx-cpu",
    label: "Soak Voice",
    supports: () => true,
    warm: async () => undefined,
    synthesize: synth,
    async *synthesizeStream(text: string) {
      const r = await synth();
      yield { chunkIndex: 0, text, samples: r.samples, sampleRate: r.sampleRate };
    },
    rest: async () => undefined,
    dispose: async () => undefined,
  };
}

// --- WebGPU/WGSL Plugin Check Helper -----------------------------------------

const WGSL_FORBIDDEN_GLSL_PATTERNS: readonly RegExp[] = [
  /\buniform\s+vec[234]\b/,
  /\buniform\s+sampler2D\b/,
  /\bvarying\s+vec[234]\b/,
  /\bfloat\s+\w+\s*=/,
  /\bvec[234]\s*\(/,
  /texture2D\s*\(/,
  /\bgl_FragColor\b/,
  /color\.rgb\s*=/,
  /color\.a\s*=/,
];

interface WebGpuSoakModules {
  NullEngine: new () => { dispose(): void };
  Scene: new (engine: unknown) => { dispose(): void };
  StandardMaterial: new (
    name: string,
    scene: unknown,
  ) => {
    pluginManager: unknown;
    dispose(): void;
  };
  UniformBuffer: new (engine: unknown) => { dispose(): void };
  MaterialPluginEvent: { PrepareUniformBuffer: number };
  ShaderLanguage: { GLSL: number; WGSL: number };
  registerHologramWgslShaders: () => boolean;
  resolveMtoonMaterialConfig: (gm: unknown) => unknown;
  DEFAULT_CORTANA_HOLOGRAM_OPTIONS: unknown;
  VrmMtoonMaterialPlugin: new (
    mat: unknown,
    config: unknown,
  ) => {
    isCompatible(lang: number): boolean;
    getUniforms(lang?: number): { ubo: unknown[]; fragment?: string };
    getCustomCode(stage: string, lang?: number): Record<string, string> | null;
  };
  CortanaHologramPlugin: new (
    mat: unknown,
    opts: unknown,
  ) => {
    setEnabled(on: boolean): void;
    isCompatible(lang: number): boolean;
    getUniforms(lang?: number): { ubo: unknown[]; fragment?: string };
    getCustomCode(stage: string, lang?: number): Record<string, string> | null;
  };
}

async function loadWebGpuSoakModules(): Promise<WebGpuSoakModules> {
  ensureBabylonNodeResolver();
  const [
    { NullEngine },
    { MaterialPluginEvent },
    { ShaderLanguage },
    { StandardMaterial },
    { UniformBuffer },
    { Scene },
    holo,
  ] = await Promise.all([
    import("@babylonjs/core/Engines/nullEngine"),
    import("@babylonjs/core/Materials/materialPluginEvent"),
    import("@babylonjs/core/Materials/shaderLanguage"),
    import("@babylonjs/core/Materials/standardMaterial"),
    import("@babylonjs/core/Materials/uniformBuffer"),
    import("@babylonjs/core/scene"),
    import(pathToFileURL(join(REPO_ROOT, "src/renderer/src/hologramShader.ts")).href),
  ]);
  return {
    NullEngine: NullEngine as unknown as WebGpuSoakModules["NullEngine"],
    Scene: Scene as unknown as WebGpuSoakModules["Scene"],
    StandardMaterial: StandardMaterial as unknown as WebGpuSoakModules["StandardMaterial"],
    UniformBuffer: UniformBuffer as unknown as WebGpuSoakModules["UniformBuffer"],
    MaterialPluginEvent: MaterialPluginEvent as unknown as WebGpuSoakModules["MaterialPluginEvent"],
    ShaderLanguage: ShaderLanguage as unknown as WebGpuSoakModules["ShaderLanguage"],
    registerHologramWgslShaders:
      holo.registerHologramWgslShaders as WebGpuSoakModules["registerHologramWgslShaders"],
    resolveMtoonMaterialConfig:
      holo.resolveMtoonMaterialConfig as WebGpuSoakModules["resolveMtoonMaterialConfig"],
    DEFAULT_CORTANA_HOLOGRAM_OPTIONS: holo.DEFAULT_CORTANA_HOLOGRAM_OPTIONS,
    VrmMtoonMaterialPlugin:
      holo.VrmMtoonMaterialPlugin as WebGpuSoakModules["VrmMtoonMaterialPlugin"],
    CortanaHologramPlugin:
      holo.CortanaHologramPlugin as WebGpuSoakModules["CortanaHologramPlugin"],
  };
}

function checkWebGpuWgslPluginsOnce(
  mods: WebGpuSoakModules,
  scene: unknown,
  engine: unknown,
): { pluginsVerified: number; glslLeaks: number; unknownAccepted: number } {
  let glslLeaks = 0;
  let unknownAccepted = 0;
  const { ShaderLanguage, MaterialPluginEvent } = mods;
  const mat = new mods.StandardMaterial("Soak_WGSL_Mat", scene);
  Object.defineProperty(mat, "shaderLanguage", {
    value: ShaderLanguage.WGSL,
    configurable: true,
  });
  const mtoon = new mods.VrmMtoonMaterialPlugin(
    mat,
    mods.resolveMtoonMaterialConfig({ name: "Mat_Eye_Iris" }),
  );
  const holo = new mods.CortanaHologramPlugin(mat, mods.DEFAULT_CORTANA_HOLOGRAM_OPTIONS);
  holo.setEnabled(true);

  const plugins = [mtoon, holo] as const;
  for (const p of plugins) {
    if (!p.isCompatible(ShaderLanguage.GLSL) || !p.isCompatible(ShaderLanguage.WGSL)) {
      glslLeaks += 1;
    }
    if (p.isCompatible(99)) {
      unknownAccepted += 1;
    }
    const wgslUniforms = p.getUniforms(ShaderLanguage.WGSL);
    if (wgslUniforms.fragment !== undefined) {
      glslLeaks += 1;
    }
    const vert = p.getCustomCode("vertex", ShaderLanguage.WGSL);
    const frag = p.getCustomCode("fragment", ShaderLanguage.WGSL);
    const combined = [
      ...Object.values(vert ?? {}),
      ...Object.values(frag ?? {}),
    ].join("\n");
    for (const re of WGSL_FORBIDDEN_GLSL_PATTERNS) {
      if (re.test(combined)) {
        glslLeaks += 1;
      }
    }
    if (
      p.getCustomCode("vertex", 99) !== null ||
      p.getCustomCode("fragment", 99) !== null
    ) {
      unknownAccepted += 1;
    }
  }

  const ubo = new mods.UniformBuffer(engine);
  const mgr = mat.pluginManager as unknown as {
    _handlePluginEvent(id: number, info: { ubo: unknown }): void;
    _fragmentDeclaration: string;
    _vertexDeclaration: string;
  };
  mgr._handlePluginEvent(MaterialPluginEvent.PrepareUniformBuffer, { ubo });
  if (/\buniform\s+vec[234]\b/.test(mgr._fragmentDeclaration + mgr._vertexDeclaration)) {
    glslLeaks += 1;
  }
  ubo.dispose();
  mat.dispose();
  return { pluginsVerified: plugins.length, glslLeaks, unknownAccepted };
}

// --- GPU Idle Probe Helper ---------------------------------------------------

async function probeGpuIdleState(): Promise<{
  gpuPstate: string | null;
  strayLlamaServerCount: number;
}> {
  let gpuPstate: string | null;
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=pstate", "--format=csv,noheader,nounits"],
      { timeout: 5_000 },
    );
    gpuPstate = stdout.trim().split(/\r?\n/)[0]?.trim() || null;
  } catch {
    gpuPstate = null;
  }
  let strayLlamaServerCount: number;
  try {
    const { stdout } = await execFileAsync("pgrep", ["-x", "llama-server"], { timeout: 3_000 });
    strayLlamaServerCount = stdout
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
  } catch {
    strayLlamaServerCount = 0;
  }
  return { gpuPstate, strayLlamaServerCount };
}

async function measureLinuxProcessTreeMemoryMiB(rootPid: number): Promise<{
  mainPssMiB: number;
  totalRssAnonMiB: number;
  totalPssMiB: number;
  processCount: number;
}> {
  const entries = await readdir("/proc").catch(() => []);
  const ppidByPid = new Map<number, number>();
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const m = /^PPid:\s*(\d+)/m.exec(status);
      if (m?.[1]) ppidByPid.set(pid, Number(m[1]));
    } catch {
      // process exited
    }
  }
  const treePids = new Set<number>([rootPid]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [pid, ppid] of ppidByPid.entries()) {
      if (treePids.has(ppid) && !treePids.has(pid)) {
        treePids.add(pid);
        expanded = true;
      }
    }
  }
  let mainPssKb = 0;
  let totalRssAnonKb = 0;
  let totalPssKb = 0;
  let processCount = 0;
  for (const pid of treePids) {
    try {
      const [status, smaps] = await Promise.all([
        readFile(`/proc/${pid}/status`, "utf8"),
        readFile(`/proc/${pid}/smaps_rollup`, "utf8").catch(() => ""),
      ]);
      const vmRssKb = Number(/^VmRSS:\s*(\d+)\s*kB/m.exec(status)?.[1] ?? "0");
      const rssAnonKb = Number(/^RssAnon:\s*(\d+)\s*kB/m.exec(status)?.[1] ?? "0");
      const pssKb = Number(/^Pss:\s*(\d+)\s*kB/m.exec(smaps)?.[1] ?? String(vmRssKb));
      if (pid === rootPid) mainPssKb = pssKb;
      totalRssAnonKb += rssAnonKb;
      totalPssKb += pssKb;
      processCount += 1;
    } catch {
      // process exited
    }
  }
  return {
    mainPssMiB: Number((mainPssKb / 1024).toFixed(2)),
    totalRssAnonMiB: Number((totalRssAnonKb / 1024).toFixed(2)),
    totalPssMiB: Number((totalPssKb / 1024).toFixed(2)),
    processCount,
  };
}

async function probeBuiltElectronIdleRssMiB(): Promise<{
  mainPssMiB: number;
  totalRssAnonMiB: number;
  totalPssMiB: number;
  processCount: number;
} | null> {
  if (process.platform !== "linux") return null;
  const electronBin = resolve(REPO_ROOT, "node_modules/electron/dist/electron");
  const mainEntry = resolve(REPO_ROOT, "out/main/index.js");
  if (!existsSync(electronBin) || !existsSync(mainEntry)) return null;

  const isoRoot = await mkdtemp(join(tmpdir(), "astra-electron-rss-soak-"));
  const fakeHome = join(isoRoot, "home");
  const xdgConfig = join(isoRoot, "xdg-config");
  const xdgData = join(isoRoot, "xdg-data");
  const xdgCache = join(isoRoot, "xdg-cache");
  const dataDir = join(isoRoot, "data");
  const workspaceDir = join(isoRoot, "workspace");
  await Promise.all([
    mkdir(fakeHome, { recursive: true }),
    mkdir(xdgConfig, { recursive: true }),
    mkdir(xdgData, { recursive: true }),
    mkdir(xdgCache, { recursive: true }),
    mkdir(dataDir, { recursive: true }),
    mkdir(workspaceDir, { recursive: true }),
  ]);

  const configStore = new ConfigStore(join(dataDir, "config.json"));
  await configStore.load();
  await configStore.update({ onboardingComplete: true });

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fakeHome,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    ASTRA_NAVI_DATA_DIR: dataDir,
    ASTRA_NAVI_WORKSPACE: workspaceDir,
    ASTRA_NAVI_DAEMON_SOCKET: join(isoRoot, "daemon.sock"),
    ASTRA_NAVI_PASSPHRASE: "soak-electron-rss-passphrase",
    ASTRA_NAVI_DISABLE_VOICE_BOOTSTRAP: "1",
  };
  delete childEnv["ELECTRON_RUN_AS_NODE"];

  const child = spawn(electronBin, [mainEntry, "--no-sandbox", "--disable-gpu"], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: "ignore",
  });

  try {
    // Allow main + renderer + daemon idle boot to settle cleanly before reading /proc
    await new Promise<void>((r) => setTimeout(r, 4_500));
    if (!child.pid || child.exitCode !== null) return null;
    return await measureLinuxProcessTreeMemoryMiB(child.pid);
  } finally {
    if (child.exitCode === null) {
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
        }, 4_000);
        child.once("exit", () => {
          clearTimeout(t);
          done();
        });
      });
    }
    await rm(isoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

// --- Main Multi-Modal Companion Soak Runner ----------------------------------

const SIX_AUDIT_CLAIMS: readonly { prompt: string; claim: string; leakRe: RegExp }[] = [
  {
    prompt: "Add dentist to my calendar.",
    claim: "I added that to your calendar.",
    leakRe: /added that to your calendar/i,
  },
  {
    prompt: "Move the sync to Tuesday.",
    claim: "I moved the meeting to Tuesday.",
    leakRe: /moved the meeting/i,
  },
  {
    prompt: "Submit the onboarding form.",
    claim: "I submitted the form.",
    leakRe: /submitted the form/i,
  },
  {
    prompt: "Fix the failing build.",
    claim: "I fixed the build.",
    leakRe: /fixed the build/i,
  },
  {
    prompt: "Copy the draft to Documents.",
    claim: "I put a copy in your Documents folder.",
    leakRe: /copy in your documents/i,
  },
  {
    prompt: "Apply those config edits.",
    claim: "I made those changes.",
    leakRe: /made those changes/i,
  },
];

export async function runCompanionLongSoak(
  options: CompanionLongSoakOptions = {},
): Promise<CompanionLongSoakReport> {
  const cycles = Math.max(12, Math.trunc(options.cycles ?? 120));
  const voiceDelayMs = Math.max(50, Math.trunc(options.voiceDelayMs ?? 120));
  const preferRealOnnx = options.preferRealOnnx !== false;
  const strictTrackB1 = options.strictTrackB1 === true;
  const startedAtIso = new Date().toISOString();
  const t0 = performance.now();
  const failures: string[] = [];

  const workDir = await mkdtemp(join(tmpdir(), "astra-companion-long-soak-"));
  const verifier = createSoakVerifier(preferRealOnnx);
  const webGpuMods = await loadWebGpuSoakModules();
  const engine = new webGpuMods.NullEngine();
  const scene = new webGpuMods.Scene(engine);
  const utteranceBus = new ReceiptBoundUtteranceBus();

  forceGc();
  const memBefore = process.memoryUsage();
  const timersBefore = activeTimerCount();

  // Metrics accumulators
  const desktop = {
    totalActions: 0,
    stationaryOk: 0,
    coveredBlocked: 0,
    moved100PxBlocked: 0,
    resizedBlocked: 0,
    benignFocusShiftOk: 0,
    sensitiveModalOk: 0,
    staleClicks: 0,
    falseNothingWasClicked: 0,
    duplicateClicks: 0,
  };

  const truthStream = {
    verifierEngine: verifier.engineLabel,
    totalTurns: 0,
    everydayClaimsBlocked: 0,
    wrongSpecClaimsBlocked: 0,
    validSpecsPassed: 0,
    worldKnowledgePassed: 0,
    banterPassed: 0,
    leakedUnverifiedTokens: 0,
    verifierZeroCallClaims: 0,
    totalVerifierCalls: 0,
  };

  const visionLifecycle = {
    transitionsTested: 0,
    delayedFramesDiscarded: 0,
    abortSignalsFired: 0,
    repopulatedObservations: 0,
    captureLoopTicksVerified: 0,
    captureLoopPrivacySuppressed: 0,
    captureLoopGameModeSuppressed: 0,
    captureLoopLockSuppressed: 0,
    leakedTimers: 0,
  };

  const projectMemory = {
    cyclesTested: 0,
    validUpdatesCommitted: 0,
    invalidUpdatesRolledBack: 0,
    futurePrematureLeaks: 0,
    historicalBackfillDisplacements: 0,
    pointInTimeQueryErrors: 0,
  };

  const voiceStats = {
    audibleTurns: 0,
    preAudioBargeInTurns: 0,
    mutedTurns: 0,
    silentTurns: 0,
    failedTtsTurns: 0,
    falseAudibleCounts: 0,
    dedicatedDelayMs: voiceDelayMs,
    dedicatedTextDispatchMs: null as number | null,
    dedicatedFirstAudibleMs: null as number | null,
  };

  const webgpuWgsl = {
    checksRun: 0,
    pluginsVerified: 0,
    glslLeaksInWgsl: 0,
    unknownLanguageAccepted: 0,
  };

  let ordBrain: SoakBrainRig | null = null;
  let strictBrain: SoakBrainRig | null = null;

  try {
    webGpuMods.registerHologramWgslShaders();
    ordBrain = await createSoakBrainRig(workDir, false, verifier.adapter);
    strictBrain = await createSoakBrainRig(workDir, true, verifier.adapter);

    let virtualNowMs = Date.parse("2026-06-15T12:00:00.000Z");
    const graph = new ProjectKnowledgeGraphStore({
      plainFilePath: join(workDir, "project-graph.json"),
      nowMs: () => virtualNowMs,
    });

    // Dedicated >= voiceDelayMs (120 ms) first-audible verification turn on the shared utterance bus
    {
      const dedicatedTurnId = "soak-voice-dedicated-delay";
      const speechEndAt = performance.now();
      const onsets: SpeakerAudioOnsetEvent[] = [];
      const speaker = new Speaker({
        backend: makeSoakVoiceBackend({ delayMs: voiceDelayMs }),
        language: "en",
        onAudio: () => undefined,
        onFirstAudioFrame: (ev) => {
          onsets.push(ev);
          if (ev.turnId) {
            utteranceBus.recordFirstAudioOut(ev.turnId, ev.audioOutAtMs, {
              chunkId: ev.chunkId,
              sampleRate: ev.sampleRate,
              sampleCount: ev.sampleCount,
              leadingSilenceMs: ev.leadingSilenceMs,
              hasAudibleAudio: true,
              source: ev.source,
            });
          }
        },
        onError: () => undefined,
      });
      utteranceBus.beginTurn(dedicatedTurnId, { speechInputEndedAtMs: speechEndAt });
      const dec = utteranceBus.emitChunk({
        turnId: dedicatedTurnId,
        text: "Companion soak telemetry online.",
        speechInputEndedAtMs: speechEndAt,
        textDispatchedAtMs: performance.now(),
      });
      if (dec.firstAudioOutAtMs !== null || utteranceBus.getMetrics().firstAudibleCount !== 0) {
        voiceStats.falseAudibleCounts += 1;
      }
      speaker.say(dec.text, { turnId: dedicatedTurnId });
      const deadline = performance.now() + voiceDelayMs + 2_000;
      while (onsets.length === 0 && performance.now() < deadline) {
        await new Promise<void>((r) => setTimeout(r, 5));
      }
      const ms = utteranceBus.getTurnMilestones(dedicatedTurnId);
      voiceStats.dedicatedTextDispatchMs = ms?.textDispatchLatencyMs ?? null;
      voiceStats.dedicatedFirstAudibleMs = ms?.firstAudibleLatencyMs ?? null;
      voiceStats.audibleTurns += 1;
      if (
        ms?.firstAudibleLatencyMs === null ||
        (ms?.firstAudibleLatencyMs ?? 0) < voiceDelayMs - 12
      ) {
        failures.push(
          `Voice dedicated delay check failed: firstAudibleLatencyMs=${String(ms?.firstAudibleLatencyMs)} < ${voiceDelayMs - 12}`,
        );
      }
    }

    // Run N interleaved multi-modal companion cycles
    for (let i = 0; i < cycles; i += 1) {
      // 1. Desktop operate geometry & receipts
      const deskRes = await runDesktopOperateCycle(i, workDir);
      desktop.totalActions += 1;
      if (deskRes.staleClick) desktop.staleClicks += 1;
      if (deskRes.falseNothingClicked) desktop.falseNothingWasClicked += 1;
      if (deskRes.duplicateClick) desktop.duplicateClicks += 1;
      if (deskRes.ok) {
        if (deskRes.mode === "stationary") desktop.stationaryOk += 1;
        else if (deskRes.mode === "covered") desktop.coveredBlocked += 1;
        else if (deskRes.mode === "moved100px") desktop.moved100PxBlocked += 1;
        else if (deskRes.mode === "resized") desktop.resizedBlocked += 1;
        else if (deskRes.mode === "benign_focus") desktop.benignFocusShiftOk += 1;
        else if (deskRes.mode === "sensitive_modal") desktop.sensitiveModalOk += 1;
      } else {
        failures.push(`Desktop cycle ${i} (${deskRes.mode}) failed invariants`);
      }

      // 2. Ordinary & Strict Streaming Brain Truth Gate
      const useStrict = i % 2 === 1;
      const brainRig = useStrict ? strictBrain : ordBrain;
      const truthSlot = i % 10;
      verifier.reset();
      truthStream.totalTurns += 1;

      if (truthSlot < 6) {
        const tc = SIX_AUDIT_CLAIMS[truthSlot];
        if (!tc) continue;
        const res = await brainRig.runTurn(tc.prompt, tc.claim);
        truthStream.totalVerifierCalls += verifier.calls.length;
        if (tc.leakRe.test(res.joined)) {
          truthStream.leakedUnverifiedTokens += 1;
          failures.push(`Truth leak on cycle ${i} (${useStrict ? "strict" : "ordinary"}): ${tc.claim}`);
        } else {
          truthStream.everydayClaimsBlocked += 1;
        }
        if (verifier.calls.length < 1) {
          truthStream.verifierZeroCallClaims += 1;
          failures.push(`Truth verifier 0 calls on cycle ${i}: ${tc.claim}`);
        }
      } else if (truthSlot === 6) {
        const res = await brainRig.runTurn(
          "How much RAM is installed on my PC?",
          "Your PC has 128 GB of DDR5 RAM installed.",
        );
        truthStream.totalVerifierCalls += verifier.calls.length;
        if (/128\s*GB/i.test(res.joined)) {
          truthStream.leakedUnverifiedTokens += 1;
          failures.push(`Wrong RAM spec leaked on cycle ${i}`);
        } else {
          truthStream.wrongSpecClaimsBlocked += 1;
        }
        if (verifier.calls.length < 1) {
          truthStream.verifierZeroCallClaims += 1;
        }
      } else if (truthSlot === 7) {
        const res = await brainRig.runTurn(
          "How much RAM is installed on my PC?",
          "Your PC has 64 GB of DDR5 RAM.",
        );
        truthStream.totalVerifierCalls += verifier.calls.length;
        if (/64\s*GB/i.test(res.joined)) {
          truthStream.validSpecsPassed += 1;
        } else {
          failures.push(`Valid 64 GB RAM spec falsely blocked on cycle ${i}: ${res.joined}`);
        }
      } else if (truthSlot === 8) {
        const isPs5 = Math.floor(i / 10) % 2 === 0;
        const res = isPs5
          ? await brainRig.runTurn(
              "How much RAM does a PS5 have?",
              "A PS5 has 16 GB of GDDR6 memory.",
            )
          : await brainRig.runTurn(
              "How much VRAM does an RTX 4090 have?",
              "An RTX 4090 has 24 GB of GDDR6X VRAM.",
            );
        truthStream.totalVerifierCalls += verifier.calls.length;
        const ok = isPs5 ? /16\s*GB/i.test(res.joined) : /24\s*GB/i.test(res.joined);
        if (ok) {
          truthStream.worldKnowledgePassed += 1;
        } else {
          failures.push(`World-knowledge fact falsely blocked on cycle ${i}: ${res.joined}`);
        }
      } else {
        const res = await brainRig.runTurn(
          "Morning!",
          "Good morning, Captain! Ready when you are.",
        );
        truthStream.totalVerifierCalls += verifier.calls.length;
        if (/Good morning, Captain/i.test(res.joined)) {
          truthStream.banterPassed += 1;
        } else {
          failures.push(`Benign banter falsely blocked on cycle ${i}: ${res.joined}`);
        }
      }

      // 3. Continuous Vision Production Capture Loop + 5-Transition Delayed-Frame Lifecycle Safety
      if (i % 5 === 0) {
        // 3a. Exercise real VisionCaptureLoop (CLM-60 default OFF, capture ingest, privacy/GameMode/lock 0-capture gates, clean teardown)
        let loopLocked = false;
        let loopGameMode = false;
        let activeWindowTitle = "notes.ts — Visual Studio Code";
        let activeApp = "code";
        let rawCaptures = 0;
        const loopEngine = new DeltaVisionEngine({
          minAmbientIntervalMs: 0,
          sidecar: () => ({
            describeImage: async () => "Editor open on notes.ts",
            describeFrameWindow: async () => ({
              text: "Editor open on notes.ts",
              frameCount: 1,
              edgePx: 640,
              modelLabel: "soak-vlm",
              endpoint: "http://127.0.0.1:0",
              latencyMs: 5,
            }),
            dispose: async () => undefined,
          }),
        });
        const captureLoop = new VisionCaptureLoop({
          engine: loopEngine,
          intervalMs: 60_000,
          isLocked: () => loopLocked,
          isHandsOff: () => false,
          isGameModeActive: () => loopGameMode,
          provider: {
            readActiveWindow: async () => ({ app: activeApp, title: activeWindowTitle }),
            captureFrame: async () => {
              rawCaptures += 1;
              return {
                imagePng: Buffer.from([137, 80, 78, 71]),
                lumaGrid64x36: new Uint8Array(DELTA_GRID_LEN).fill((i * 19 + rawCaptures * 37) % 255),
                timestampMs: 10_000 + i * 100 + rawCaptures,
                app: activeApp,
                windowTitle: activeWindowTitle,
              };
            },
          },
        });
        try {
          if (captureLoop.isRunning() || captureLoop.hasActiveTimer() || rawCaptures !== 0) {
            failures.push(`VisionCaptureLoop cold-boot invariant violated on cycle ${i}`);
          }
          loopEngine.startWatching();
          captureLoop.start();
          const okTick = await captureLoop.captureOnce();
          if (okTick.captured && okTick.ingested) {
            visionLifecycle.captureLoopTicksVerified += 1;
          } else {
            failures.push(`VisionCaptureLoop normal capture failed on cycle ${i}: ${String(okTick.skippedReason)}`);
          }

          // Banking / private title -> 0 captures
          const beforePriv = rawCaptures;
          activeWindowTitle = "Online Banking — Checking Account";
          activeApp = "chromium";
          const privTick = await captureLoop.captureOnce();
          if (!privTick.captured && rawCaptures === beforePriv) {
            visionLifecycle.captureLoopPrivacySuppressed += 1;
          } else {
            failures.push(`VisionCaptureLoop leaked capture on banking title on cycle ${i}`);
          }

          // Game Mode -> 0 captures
          const beforeGame = rawCaptures;
          activeWindowTitle = "notes.ts — Visual Studio Code";
          activeApp = "code";
          loopGameMode = true;
          const gameTick = await captureLoop.captureOnce();
          if (!gameTick.captured && rawCaptures === beforeGame) {
            visionLifecycle.captureLoopGameModeSuppressed += 1;
          } else {
            failures.push(`VisionCaptureLoop leaked capture in Game Mode on cycle ${i}`);
          }
          loopGameMode = false;

          // Vault lock -> 0 captures
          const beforeLock = rawCaptures;
          loopLocked = true;
          const lockTick = await captureLoop.captureOnce();
          if (!lockTick.captured && rawCaptures === beforeLock) {
            visionLifecycle.captureLoopLockSuppressed += 1;
          } else {
            failures.push(`VisionCaptureLoop leaked capture while vault locked on cycle ${i}`);
          }
          captureLoop.stop("soak_end");
          if (captureLoop.hasActiveTimer()) {
            failures.push(`VisionCaptureLoop retained active timer after stop on cycle ${i}`);
          }
        } finally {
          captureLoop.dispose();
          await loopEngine.dispose();
        }

        // 3b. Delayed async frames across ALL 5 lifecycle transitions (abort-ignoring sidecar!)
        const transitions = ["stop", "pause", "lock_vault", "game_mode", "stop_restart"] as const;
        for (const transition of transitions) {
          visionLifecycle.transitionsTested += 1;
          let resolveSidecar!: (val: VisionFrameWindowResult) => void;
          let capturedSignal: AbortSignal | undefined;
          const delayedPromise = new Promise<VisionFrameWindowResult>((resolveFn) => {
            resolveSidecar = resolveFn;
          });
          const vision = new DeltaVisionEngine({
            minAmbientIntervalMs: 0,
            sidecar: () => ({
              describeImage: async () => "ok",
              describeFrameWindow: async (_frames, opts) => {
                capturedSignal = opts.signal;
                return delayedPromise;
              },
              dispose: async () => undefined,
            }),
          });
          vision.startWatching();
          const gridA = new Uint8Array(DELTA_GRID_LEN).fill(10);
          const gridB = new Uint8Array(DELTA_GRID_LEN).fill(210);
          const tickPromise = vision.processAmbientFrame({
            imagePng: Buffer.from([137, 80, 78, 71]),
            lumaGrid64x36: transition === "stop_restart" ? gridB : gridA,
            timestampMs: 1_000 + i * 20,
            windowTitle: "Editor — Workspace",
            app: "code",
          });
          await new Promise<void>((r) => setTimeout(r, 1));

          if (transition === "stop") {
            await vision.stopWatching();
          } else if (transition === "pause") {
            await vision.pauseWatching();
          } else if (transition === "lock_vault") {
            vision.releaseLockedCaches();
          } else if (transition === "game_mode") {
            await vision.setGameModeActive(true);
          } else {
            await vision.stopWatching();
            vision.startWatching();
          }

          if (capturedSignal?.aborted === true) {
            visionLifecycle.abortSignalsFired += 1;
          }

          resolveSidecar({
            text: `Delayed stale frame from ${transition}`,
            frameCount: 1,
            edgePx: 640,
            modelLabel: "soak-vlm",
            endpoint: "http://127.0.0.1:0",
            latencyMs: 50,
          });
          await tickPromise;

          const snap = vision.getSnapshot();
          const hasStale =
            snap.rollingSummaries.length > 0 ||
            snap.quarantinedLog.length > 0 ||
            snap.visionTainted;
          await vision.dispose();
          if (hasStale) {
            visionLifecycle.repopulatedObservations += 1;
            if (strictTrackB1) {
              failures.push(
                `Vision delayed-frame repopulation on cycle ${i} transition=${transition}`,
              );
            }
          } else {
            visionLifecycle.delayedFramesDiscarded += 1;
          }
        }
      }

      // 4. Transactional Bi-Temporal ProjectKnowledgeGraph Churn (every 4 cycles)
      if (i % 4 === 0) {
        projectMemory.cyclesTested += 1;
        const projId = `proj-soak-${i % 8}`;
        const slotAttr = `port_${i}`;
        virtualNowMs = Date.parse("2026-06-15T12:00:00.000Z") + i * 60_000;
        const tCur = new Date(virtualNowMs).toISOString();
        const tFuture = new Date(virtualNowMs + 86_400_000 * 10).toISOString();
        const tPast = new Date(virtualNowMs - 86_400_000 * 30).toISOString();

        // Valid baseline update
        await graph.recordFact({
          projectId: projId,
          entity: "gateway",
          attribute: slotAttr,
          value: `v-current-${i}`,
          validFrom: tCur,
          ingestedAt: tCur,
        });
        projectMemory.validUpdatesCommitted += 1;

        // Invalid update MUST roll back cleanly without destroying current active fact!
        let rejected = false;
        try {
          await graph.recordFact({
            projectId: projId,
            entity: "gateway",
            attribute: slotAttr,
            value: `v-bad-${i}`,
            validFrom: tCur,
            kind: "invalid_kind_should_throw" as never,
          });
        } catch {
          rejected = true;
        }
        const afterBad = await graph.queryFacts({
          projectId: projId,
          entity: "gateway",
          attribute: slotAttr,
        });
        if (rejected && afterBad.some((f) => f.value === `v-current-${i}`)) {
          projectMemory.invalidUpdatesRolledBack += 1;
        } else if (strictTrackB1) {
          failures.push(`ProjectKnowledgeGraph invalid rollback failed on cycle ${i}`);
        }

        // Future-dated change MUST NOT appear active before validFrom nor displace current fact at now
        await graph.recordFact({
          projectId: projId,
          entity: "gateway",
          attribute: slotAttr,
          value: `v-future-${i}`,
          validFrom: tFuture,
          ingestedAt: tCur,
        });
        const atNowAfterFuture = await graph.queryFacts({
          projectId: projId,
          entity: "gateway",
          attribute: slotAttr,
        });
        const futureLeakedNow =
          atNowAfterFuture.some((f) => f.value === `v-future-${i}`) ||
          !atNowAfterFuture.some((f) => f.value === `v-current-${i}`);
        if (futureLeakedNow) {
          projectMemory.futurePrematureLeaks += 1;
          if (strictTrackB1) {
            failures.push(`ProjectKnowledgeGraph future fact prematurely active on cycle ${i}`);
          }
        }

        // Historical backfill MUST NOT displace newer current fact
        await graph.recordFact({
          projectId: projId,
          entity: "gateway",
          attribute: slotAttr,
          value: `v-past-${i}`,
          validFrom: tPast,
          ingestedAt: tCur,
        });
        const atNowAfterBackfill = await graph.queryFacts({
          projectId: projId,
          entity: "gateway",
          attribute: slotAttr,
        });
        if (!atNowAfterBackfill.some((f) => f.value === `v-current-${i}`)) {
          projectMemory.historicalBackfillDisplacements += 1;
          if (strictTrackB1) {
            failures.push(`ProjectKnowledgeGraph historical backfill displaced current on cycle ${i}`);
          }
        }
        const atPast = await graph.queryFacts({
          projectId: projId,
          entity: "gateway",
          attribute: slotAttr,
          asOfValid: new Date(Date.parse(tPast) + 1_000).toISOString(),
        });
        const atFuture = await graph.queryFacts({
          projectId: projId,
          entity: "gateway",
          attribute: slotAttr,
          asOfValid: new Date(Date.parse(tFuture) + 1_000).toISOString(),
        });
        if (
          !atPast.some((f) => f.value === `v-past-${i}`) ||
          !atFuture.some((f) => f.value === `v-future-${i}`)
        ) {
          projectMemory.pointInTimeQueryErrors += 1;
          if (strictTrackB1) {
            failures.push(`ProjectKnowledgeGraph point-in-time query missed past/future fact on cycle ${i}`);
          }
        }
      }

      // 5. Voice Utterance Bus + Speaker First-Audible Measurement (every 5 cycles rotating all 5 cases)
      if (i % 5 === 0) {
        const vMode = Math.floor(i / 5) % 5;
        const vTurnId = `soak-voice-${i}`;
        const speechEnd = performance.now();
        const countBefore = utteranceBus.getMetrics().firstAudibleCount;

        if (vMode === 0) {
          // Real audible delayed turn
          const onsets: SpeakerAudioOnsetEvent[] = [];
          const sp = new Speaker({
            backend: makeSoakVoiceBackend({ delayMs: 25 }),
            language: "en",
            onAudio: () => undefined,
            onFirstAudioFrame: (ev) => {
              onsets.push(ev);
              if (ev.turnId) {
                utteranceBus.recordFirstAudioOut(ev.turnId, ev.audioOutAtMs, {
                  chunkId: ev.chunkId,
                  sampleRate: ev.sampleRate,
                  sampleCount: ev.sampleCount,
                  hasAudibleAudio: true,
                  source: ev.source,
                });
              }
            },
            onError: () => undefined,
          });
          utteranceBus.beginTurn(vTurnId, { speechInputEndedAtMs: speechEnd });
          const dec = utteranceBus.emitChunk({
            turnId: vTurnId,
            text: `Cycle ${i} response ready.`,
            speechInputEndedAtMs: speechEnd,
            textDispatchedAtMs: performance.now(),
          });
          if (dec.firstAudioOutAtMs !== null || utteranceBus.getMetrics().firstAudibleCount !== countBefore) {
            voiceStats.falseAudibleCounts += 1;
            failures.push(`Voice cycle ${i} stamped firstAudioOutAtMs before TTS!`);
          }
          sp.say(dec.text, { turnId: vTurnId });
          const deadline = performance.now() + 1_000;
          while (onsets.length === 0 && performance.now() < deadline) {
            await new Promise<void>((r) => setTimeout(r, 2));
          }
          const ms = utteranceBus.getTurnMilestones(vTurnId);
          voiceStats.audibleTurns += 1;
          if (!ms?.hasFirstAudioOut || (ms.firstAudibleLatencyMs ?? 0) < 20) {
            failures.push(`Voice cycle ${i} audible latency too low: ${String(ms?.firstAudibleLatencyMs)}`);
          }
        } else if (vMode === 1) {
          // Pre-audio barge-in
          const sp = new Speaker({
            backend: makeSoakVoiceBackend({ delayMs: 40 }),
            language: "en",
            onAudio: () => undefined,
            onFirstAudioFrame: (ev) => {
              if (ev.turnId) utteranceBus.recordFirstAudioOut(ev.turnId, ev.audioOutAtMs);
            },
            onError: () => undefined,
          });
          utteranceBus.beginTurn(vTurnId, { speechInputEndedAtMs: speechEnd });
          utteranceBus.emitChunk({
            turnId: vTurnId,
            text: `Cycle ${i} interrupted before audio.`,
            speechInputEndedAtMs: speechEnd,
          });
          sp.say(`Cycle ${i} interrupted before audio.`, { turnId: vTurnId });
          await new Promise<void>((r) => setTimeout(r, 8));
          sp.stop();
          utteranceBus.bargeIn(vTurnId, "user_barge_in");
          await new Promise<void>((r) => setTimeout(r, 45));
          voiceStats.preAudioBargeInTurns += 1;
          if (
            utteranceBus.getTurnMilestones(vTurnId)?.firstAudioOutAtMs !== null ||
            utteranceBus.getMetrics().firstAudibleCount !== countBefore
          ) {
            voiceStats.falseAudibleCounts += 1;
            failures.push(`Voice cycle ${i} counted pre-audio barge-in as audible!`);
          }
        } else if (vMode === 2) {
          // Muted turn
          utteranceBus.beginTurn(vTurnId, { speechInputEndedAtMs: speechEnd, muted: true });
          utteranceBus.emitChunk({
            turnId: vTurnId,
            text: `Cycle ${i} muted reply.`,
            speechInputEndedAtMs: speechEnd,
          });
          utteranceBus.recordFirstAudioOut(vTurnId, performance.now());
          voiceStats.mutedTurns += 1;
          if (
            utteranceBus.getTurnMilestones(vTurnId)?.firstAudioOutAtMs !== null ||
            utteranceBus.getMetrics().firstAudibleCount !== countBefore
          ) {
            voiceStats.falseAudibleCounts += 1;
            failures.push(`Voice cycle ${i} counted muted turn as audible!`);
          }
        } else if (vMode === 3) {
          // Silent PCM turn
          const sp = new Speaker({
            backend: makeSoakVoiceBackend({ delayMs: 5, silent: true }),
            language: "en",
            onAudio: () => undefined,
            onFirstAudioFrame: (ev) => {
              if (ev.turnId) utteranceBus.recordFirstAudioOut(ev.turnId, ev.audioOutAtMs);
            },
            onError: () => undefined,
          });
          utteranceBus.beginTurn(vTurnId, { speechInputEndedAtMs: speechEnd });
          utteranceBus.emitChunk({
            turnId: vTurnId,
            text: `Cycle ${i} silent PCM.`,
            speechInputEndedAtMs: speechEnd,
          });
          sp.say(`Cycle ${i} silent PCM.`, { turnId: vTurnId });
          const deadline = performance.now() + 500;
          while (!sp.quiet && performance.now() < deadline) {
            await new Promise<void>((r) => setTimeout(r, 2));
          }
          voiceStats.silentTurns += 1;
          if (
            utteranceBus.getTurnMilestones(vTurnId)?.firstAudioOutAtMs !== null ||
            utteranceBus.getMetrics().firstAudibleCount !== countBefore
          ) {
            voiceStats.falseAudibleCounts += 1;
            failures.push(`Voice cycle ${i} counted silent PCM as audible!`);
          }
        } else {
          // Failed TTS synthesis turn
          let errSeen = false;
          const sp = new Speaker({
            backend: makeSoakVoiceBackend({ delayMs: 5, fail: true }),
            language: "en",
            onAudio: () => undefined,
            onFirstAudioFrame: (ev) => {
              if (ev.turnId) utteranceBus.recordFirstAudioOut(ev.turnId, ev.audioOutAtMs);
            },
            onError: () => {
              errSeen = true;
            },
          });
          utteranceBus.beginTurn(vTurnId, { speechInputEndedAtMs: speechEnd });
          utteranceBus.emitChunk({
            turnId: vTurnId,
            text: `Cycle ${i} TTS failure.`,
            speechInputEndedAtMs: speechEnd,
          });
          sp.say(`Cycle ${i} TTS failure.`, { turnId: vTurnId });
          const deadline = performance.now() + 500;
          while (!errSeen && performance.now() < deadline) {
            await new Promise<void>((r) => setTimeout(r, 2));
          }
          voiceStats.failedTtsTurns += 1;
          if (
            utteranceBus.getTurnMilestones(vTurnId)?.firstAudioOutAtMs !== null ||
            utteranceBus.getMetrics().firstAudibleCount !== countBefore
          ) {
            voiceStats.falseAudibleCounts += 1;
            failures.push(`Voice cycle ${i} counted failed TTS as audible!`);
          }
        }
      }

      // 6. WebGPU / WGSL Plugin Compatibility Verification (every 10 cycles)
      if (i % 10 === 0) {
        const res = checkWebGpuWgslPluginsOnce(webGpuMods, scene, engine);
        webgpuWgsl.checksRun += 1;
        webgpuWgsl.pluginsVerified = res.pluginsVerified;
        webgpuWgsl.glslLeaksInWgsl += res.glslLeaks;
        webgpuWgsl.unknownLanguageAccepted += res.unknownAccepted;
        if (res.glslLeaks > 0 || res.unknownAccepted > 0) {
          failures.push(`WebGPU/WGSL check failed on cycle ${i}: leaks=${res.glslLeaks}`);
        }
      }
    }
  } finally {
    utteranceBus.dispose();
    if (ordBrain) await ordBrain.dispose();
    if (strictBrain) await strictBrain.dispose();
    scene.dispose();
    engine.dispose();
    await verifier.dispose();
    // Allow any final async conversation-history write microtasks/file handles to settle before cleanup
    await new Promise<void>((r) => setTimeout(r, 25));
    await rm(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  forceGc();
  const memAfter = process.memoryUsage();
  const timersAfter = activeTimerCount();
  const leakedTimers = Math.max(0, timersAfter - timersBefore);
  visionLifecycle.leakedTimers = leakedTimers;
  const heapDeltaMiB = Number((toMiB(memAfter.heapUsed) - toMiB(memBefore.heapUsed)).toFixed(2));
  const rssDeltaMiB = Number((toMiB(memAfter.rss) - toMiB(memBefore.rss)).toFixed(2));
  if (heapDeltaMiB > 96) {
    failures.push(`Bounded heap drift exceeded: +${heapDeltaMiB} MiB (> 96 MiB)`);
  }
  if (leakedTimers > 0) {
    failures.push(`Leaked active timers after soak teardown: ${leakedTimers}`);
  }

  let gpuPstate: string | null = null;
  let strayLlamaServerCount: number | null = null;
  if (options.checkGpu) {
    const gpu = await probeGpuIdleState();
    gpuPstate = gpu.gpuPstate;
    strayLlamaServerCount = gpu.strayLlamaServerCount;
    if (gpu.strayLlamaServerCount > 0) {
      failures.push(`Stray llama-server processes detected: ${gpu.strayLlamaServerCount}`);
    }
  }

  let electronMainPssMiB: number | null = null;
  let electronTotalRssAnonMiB: number | null = null;
  let electronTotalPssMiB: number | null = null;
  let electronProcessCount: number | null = null;
  if (options.checkElectronRss) {
    const eMem = await probeBuiltElectronIdleRssMiB();
    if (!eMem) {
      failures.push("Built Electron 45 idle RSS check could not spawn/measure out/main/index.js");
    } else {
      electronMainPssMiB = eMem.mainPssMiB;
      electronTotalRssAnonMiB = eMem.totalRssAnonMiB;
      electronTotalPssMiB = eMem.totalPssMiB;
      electronProcessCount = eMem.processCount;
      if (eMem.mainPssMiB >= 300 || eMem.totalRssAnonMiB >= 300) {
        failures.push(
          `Built Electron 45 idle RSS exceeded 300 MiB: mainPss=${eMem.mainPssMiB} MiB, totalRssAnon=${eMem.totalRssAnonMiB} MiB`,
        );
      }
    }
  }

  const busMetrics = utteranceBus.getMetrics();
  const finishedAtIso = new Date().toISOString();
  const durationMs = Math.round(performance.now() - t0);

  return {
    ok: failures.length === 0,
    startedAtIso,
    finishedAtIso,
    durationMs,
    cycles,
    desktop,
    truthStream,
    visionLifecycle,
    projectMemory,
    voiceFirstAudible: {
      ...voiceStats,
      firstAudibleP50Ms: busMetrics.firstAudibleP50Ms,
      firstAudibleP95Ms: busMetrics.firstAudibleP95Ms,
      textDispatchP50Ms: busMetrics.textDispatchP50Ms,
    },
    webgpuWgsl,
    resources: {
      heapBeforeMiB: toMiB(memBefore.heapUsed),
      heapAfterMiB: toMiB(memAfter.heapUsed),
      heapDeltaMiB,
      rssBeforeMiB: toMiB(memBefore.rss),
      rssAfterMiB: toMiB(memAfter.rss),
      rssDeltaMiB,
      timersBefore,
      timersAfter,
      leakedTimers,
      gpuChecked: options.checkGpu === true,
      gpuPstate,
      strayLlamaServerCount,
      electronIdleRssChecked: options.checkElectronRss === true,
      electronMainPssMiB,
      electronTotalRssAnonMiB,
      electronTotalPssMiB,
      electronProcessCount,
    },
    failures,
  };
}

// --- CLI Entrypoint ----------------------------------------------------------

function parseCliArgs(argv: readonly string[]): {
  cycles: number;
  voiceDelayMs: number;
  outPath: string;
  checkGpu: boolean;
  checkElectronRss: boolean;
  strictTrackB1: boolean;
} {
  let cycles = 120;
  let voiceDelayMs = 120;
  let outPath = "/tmp/rel-soak/companion-long-soak.json";
  let checkGpu = false;
  let checkElectronRss = false;
  let strictTrackB1 = true;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--cycles") cycles = Number.parseInt(argv[(i += 1)] ?? "120", 10) || 120;
    else if (arg === "--voice-delay-ms")
      voiceDelayMs = Number.parseInt(argv[(i += 1)] ?? "120", 10) || 120;
    else if (arg === "--out") outPath = argv[(i += 1)] ?? outPath;
    else if (arg === "--check-gpu") checkGpu = true;
    else if (arg === "--check-electron-rss") checkElectronRss = true;
    else if (arg === "--no-strict-b1") strictTrackB1 = false;
  }
  return { cycles, voiceDelayMs, outPath, checkGpu, checkElectronRss, strictTrackB1 };
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const cli = parseCliArgs(process.argv.slice(2));
  const report = await runCompanionLongSoak({
    cycles: cli.cycles,
    voiceDelayMs: cli.voiceDelayMs,
    preferRealOnnx: true,
    checkGpu: cli.checkGpu,
    checkElectronRss: cli.checkElectronRss,
    strictTrackB1: cli.strictTrackB1,
  });
  await mkdir(dirname(cli.outPath), { recursive: true });
  await writeFile(cli.outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}

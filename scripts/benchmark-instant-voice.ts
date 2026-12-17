import { mkdtemp, rm } from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import type { DesktopApp } from "../src/core/apps.ts";
import {
  FastVoiceTimerManager,
  tryHandleFastVoiceCommand,
  warmFastVoiceEarcons,
  type FastVoiceCommandKind,
  type FastVoiceLatencyTelemetry,
} from "../src/core/fastVoiceCommands.ts";
import { GameWatch } from "../src/core/gameWatch.ts";
import { MissionInboxStore } from "../src/core/missionInbox.ts";

/**
 * Live latency benchmark for Astra Navi's zero-LLM instant voice fast path.
 *
 * Measures real wall-clock EOS -> first meaningful PCM16 audio frame emitted across
 * all 5 everyday command classes (`timer`, `mute`, `stop`, `app_launch`, `task_status`)
 * under two conditions:
 *   1. Idle desktop baseline
 *   2. Active Game Mode (`GameWatch` active + live `worker_threads` CPU contention)
 *
 * Usage:
 *   node scripts/benchmark-instant-voice.ts [--iterations 25] [--json]
 */

type BenchmarkClass = Exclude<
  FastVoiceCommandKind,
  "undo" | "hands_off" | "watch" | "mark_selection" | "forget_marks" | "reanchor_marks"
>;

const CLASSES: readonly BenchmarkClass[] = [
  "timer",
  "mute",
  "stop",
  "app_launch",
  "task_status",
];

const SAMPLE_UTTERANCES: Readonly<Record<BenchmarkClass, readonly string[]>> = {
  timer: [
    "set a 5 minute timer",
    "timer 30 seconds for pasta",
    "how much time left",
    "cancel the pasta timer",
  ],
  mute: ["mute", "mute mic", "unmute voice", "mute Astra"],
  stop: ["stop that", "belay that", "cancel that", "stop"],
  app_launch: ["open VS Code", "launch Unreal", "open Firefox"],
  task_status: ["where were we?", "task status", "what are you doing"],
};

const SIMULATED_APPS: readonly DesktopApp[] = [
  {
    id: "code",
    name: "Visual Studio Code",
    description: "Code Editing. Redefined.",
    keywords: ["vscode", "vs code", "editor", "ide"],
  },
  {
    id: "com.epicgames.UnrealEditor",
    name: "Unreal Editor",
    description: "Unreal Engine 5 Editor",
    keywords: ["unreal", "ue5", "game engine", "3d"],
  },
  {
    id: "firefox",
    name: "Firefox",
    description: "Web Browser",
    keywords: ["browser", "web", "mozilla"],
  },
  ...Array.from({ length: 120 }, (_, i) => ({
    id: `org.desktop.utility.app${i + 1}`,
    name: `Desktop Utility ${i + 1}`,
    description: `General desktop tool ${i + 1}`,
    keywords: ["utility", "desktop", `tool${i + 1}`],
  })),
];

interface Stats {
  count: number;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  meanMs: number;
}

function computeStats(values: readonly number[]): Stats {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) {
    return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, meanMs: 0 };
  }
  const at = (q: number): number => {
    const idx = Math.min(n - 1, Math.max(0, Math.ceil(q * n) - 1));
    return sorted[idx] ?? 0;
  };
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: n,
    minMs: sorted[0] ?? 0,
    p50Ms: at(0.5),
    p95Ms: at(0.95),
    maxMs: sorted[n - 1] ?? 0,
    meanMs: sum / n,
  };
}

function pcm16PeakAbs(pcm: Buffer): number {
  let peak = 0;
  for (let i = 0; i + 1 < pcm.length; i += 2) {
    const v = Math.abs(pcm.readInt16LE(i));
    if (v > peak) peak = v;
  }
  return peak;
}

function startCpuContentionWorkers(count: number): Worker[] {
  const workerScript = `
    const { parentPort } = require("node:worker_threads");
    let running = true;
    parentPort.on("message", (msg) => {
      if (msg === "stop") running = false;
    });
    let acc = 0;
    function burn() {
      const end = performance.now() + 25;
      while (performance.now() < end) {
        for (let i = 1; i < 4096; i++) {
          acc = (acc + Math.sin(i * 0.013) * Math.cos(i * 0.017)) % 1000;
        }
      }
      if (running) setImmediate(burn);
    }
    burn();
  `;
  const workers: Worker[] = [];
  for (let i = 0; i < count; i += 1) {
    workers.push(new Worker(workerScript, { eval: true }));
  }
  return workers;
}

async function stopCpuContentionWorkers(workers: readonly Worker[]): Promise<void> {
  await Promise.all(
    workers.map(async (worker) => {
      worker.postMessage("stop");
      await worker.terminate().catch(() => undefined);
    }),
  );
}

interface RegimeReport {
  regime: "idle" | "game_mode_cpu_load";
  gameActive: boolean;
  gameName: string | null;
  cpuWorkers: number;
  overall: Stats;
  byClass: Record<BenchmarkClass, Stats>;
  p95Under100ms: boolean;
}

async function runRegime(options: {
  regime: "idle" | "game_mode_cpu_load";
  iterationsPerClass: number;
  dir: string;
}): Promise<RegimeReport> {
  const { regime, iterationsPerClass, dir } = options;
  const activeGame = regime === "game_mode_cpu_load";
  const gameNameExpected = activeGame ? "EldenRing.exe" : null;

  const gameWatch = new GameWatch({
    file: join(dir, `play-log-${regime}.json`),
    look: async () => gameNameExpected,
  });
  await gameWatch.start();
  if (activeGame) {
    await gameWatch.look();
    await gameWatch.look();
    if (gameWatch.current()?.game !== gameNameExpected) {
      throw new Error(`Expected GameWatch to enter "${gameNameExpected}" mode.`);
    }
  }

  const inbox = new MissionInboxStore({
    file: join(dir, `inbox-${regime}.json`),
  });
  await inbox.upsertTask({
    taskId: `bench-task-${regime}`,
    title: "Compile shader cache and run unit tests",
    summary: "Verifying Unreal build pipeline",
    status: "running",
    progress: "Step 2/3",
    source: "desktop",
  });
  await inbox.recordVerifiedOutcome({
    taskId: `bench-task-${regime}`,
    label: "Typecheck passed",
    detail: "0 errors in node and web configs",
  });
  await inbox.setNextDecision({
    taskId: `bench-task-${regime}`,
    kind: "approval",
    prompt: "Proceed with deploying build artifacts?",
    options: ["Approve", "Deny"],
  });

  const timers = new FastVoiceTimerManager({
    file: join(dir, `timers-${regime}.json`),
  });
  await timers.start();

  const cpuCount = cpus().length;
  const workerCount = activeGame ? Math.max(4, Math.min(16, cpuCount)) : 0;
  const workers = workerCount > 0 ? startCpuContentionWorkers(workerCount) : [];

  // Let contention workers ramp up briefly before timing begins.
  if (workers.length > 0) {
    await new Promise((resolve) => setTimeout(resolve, 60));
  }

  const perClassSamples: Record<BenchmarkClass, number[]> = {
    timer: [],
    mute: [],
    stop: [],
    app_launch: [],
    task_status: [],
  };
  const allSamples: number[] = [];
  const allTelemetry: FastVoiceLatencyTelemetry[] = [];

  try {
    for (let iter = 0; iter < iterationsPerClass; iter += 1) {
      for (const cls of CLASSES) {
        if (cls === "stop") {
          // Ensure an active task exists before each stop iteration.
          await inbox.upsertTask({
            taskId: `bench-task-${regime}`,
            title: "Compile shader cache and run unit tests",
            status: "running",
            progress: `Iteration ${iter + 1}`,
          });
        }
        const utterances = SAMPLE_UTTERANCES[cls];
        const utterance = utterances[iter % utterances.length] ?? utterances[0] ?? "";
        let capturedBytes = 0;
        let capturedPeak = 0;
        let capturedSampleRate = 0;
        let firstSoundWallMs = 0;

        const eosAtMs = performance.now();
        const result = await tryHandleFastVoiceCommand(utterance, {
          eosAtMs,
          timers,
          missionInbox: inbox,
          gameWatch,
          setMuted: () => undefined,
          stopSpeaking: () => undefined,
          interruptTurn: () => undefined,
          listApps: async () => [...SIMULATED_APPS],
          openApp: async (id) => {
            const app = SIMULATED_APPS.find((entry) => entry.id === id);
            if (!app) throw new Error(`Unknown app ${id}`);
            return app;
          },
          policyContext: { workspace: dir },
          onAudioFrame: (frame) => {
            firstSoundWallMs = performance.now();
            capturedBytes = frame.pcm16le.length;
            capturedPeak = pcm16PeakAbs(frame.pcm16le);
            capturedSampleRate = frame.sampleRate;
          },
          onTelemetry: (telemetry) => {
            allTelemetry.push(telemetry);
          },
        });

        if (!result.matched) {
          throw new Error(`Benchmark utterance failed to match fast path: "${utterance}"`);
        }
        if (capturedBytes <= 0 || capturedPeak <= 0 || capturedSampleRate !== 24_000) {
          throw new Error(
            `Expected non-silent 24kHz PCM16 audio frame for "${utterance}" (bytes=${capturedBytes}, peak=${capturedPeak}, rate=${capturedSampleRate})`,
          );
        }
        if (result.telemetry.gameActive !== activeGame || result.telemetry.gameName !== gameNameExpected) {
          throw new Error(
            `Telemetry game mismatch: got active=${String(result.telemetry.gameActive)}, name=${String(result.telemetry.gameName)}`,
          );
        }

        const measuredMs = Math.max(0, firstSoundWallMs - eosAtMs);
        perClassSamples[cls].push(measuredMs);
        allSamples.push(measuredMs);
      }
    }
  } finally {
    await stopCpuContentionWorkers(workers);
    timers.stop();
    await timers.flush();
    await inbox.flush();
    await gameWatch.stop();
  }

  const byClass = Object.fromEntries(
    CLASSES.map((cls) => [cls, computeStats(perClassSamples[cls])]),
  ) as Record<BenchmarkClass, Stats>;
  const overall = computeStats(allSamples);

  return {
    regime,
    gameActive: activeGame,
    gameName: gameNameExpected,
    cpuWorkers: workerCount,
    overall,
    byClass,
    p95Under100ms: overall.p95Ms < 100 && allTelemetry.every((t) => t.eosToFirstSoundMs < 100),
  };
}

function fmt(ms: number): string {
  return `${ms.toFixed(2)} ms`;
}

function printTable(report: RegimeReport): void {
  const title =
    report.regime === "idle"
      ? "Idle Desktop Baseline (gameActive=false, cpuWorkers=0)"
      : `Active Game Mode (gameActive=true, game="${report.gameName}", cpuWorkers=${report.cpuWorkers})`;
  console.log(`\n=== ${title} ===`);
  console.log("Class         | Count |     p50 |     p95 |     max |    mean");
  console.log("--------------+-------+---------+---------+---------+--------");
  for (const cls of CLASSES) {
    const s = report.byClass[cls];
    console.log(
      `${cls.padEnd(13)} | ${String(s.count).padStart(5)} | ${fmt(s.p50Ms).padStart(7)} | ${fmt(s.p95Ms).padStart(7)} | ${fmt(s.maxMs).padStart(7)} | ${fmt(s.meanMs).padStart(7)}`,
    );
  }
  console.log("--------------+-------+---------+---------+---------+--------");
  const o = report.overall;
  console.log(
    `${"OVERALL".padEnd(13)} | ${String(o.count).padStart(5)} | ${fmt(o.p50Ms).padStart(7)} | ${fmt(o.p95Ms).padStart(7)} | ${fmt(o.maxMs).padStart(7)} | ${fmt(o.meanMs).padStart(7)}`,
  );
  console.log(`Target (< 100 ms p95 EOS -> first PCM16 sound): ${report.p95Under100ms ? "PASS" : "FAIL"}`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const iterIdx = args.indexOf("--iterations");
  const iterationsPerClass =
    iterIdx >= 0 && args[iterIdx + 1] ? Math.max(5, Number(args[iterIdx + 1]) || 25) : 25;

  warmFastVoiceEarcons();

  const dir = await mkdtemp(join(tmpdir(), "astra-voice-bench-"));
  try {
    const idle = await runRegime({ regime: "idle", iterationsPerClass, dir });
    const gameMode = await runRegime({
      regime: "game_mode_cpu_load",
      iterationsPerClass,
      dir,
    });

    if (asJson) {
      console.log(JSON.stringify({ idle, gameMode }, null, 2));
    } else {
      console.log("Astra Navi Instant Voice Fast-Path Benchmark (EOS -> first PCM16 audio frame)");
      console.log(`Iterations per command class: ${iterationsPerClass} (5 classes = ${iterationsPerClass * 5} runs/regime)`);
      printTable(idle);
      printTable(gameMode);
      console.log(
        `\nReference comparison: typical local/cloud LLM turn first-audio latency is ~1,200-4,000 ms; fast local path achieves p95=${fmt(idle.overall.p95Ms)} (idle) and p95=${fmt(gameMode.overall.p95Ms)} (active Game Mode + CPU load).`,
      );
    }

    if (!idle.p95Under100ms || !gameMode.p95Under100ms) {
      process.exitCode = 1;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await main();

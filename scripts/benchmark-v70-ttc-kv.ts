#!/usr/bin/env node
/**
 * Phase v7.0 Track 1 Live RTX PRO 4500 Exit Proofs (`BENCHMARKS.md §40`).
 *
 * Runs strictly sequentially against real `/usr/local/lib/ollama/llama-server` CUDA
 * through Astra's production `ManagedLlamaServerBackend`, `ManagedLlamaChatSession`,
 * `routeTestTimeCompute`, `SessionKvPrefixStabilizer`, `Slot0ThinkingFlushGuard`,
 * and `SpeculativeAcceptanceTracker`.
 *
 * Measures:
 *   5a. Voice fast-turn TTFT (`N = 20` turns, `Qwen3.5-9B-Q4_K_M`, `spoken: true`)
 *   5b. Interactive tool-turn TTFT (`N = 20` turns, `Qwen3.5-9B-Q4_K_M`, `spoken: false`)
 *   5c. Live 10-turn multi-tool + slot-1 vision/verifier session KV reuse (`>= 85%`, `0` slot-0 flushes)
 *   5d. Speculative decoding (`--spec-type`) & asymmetric KV (`-ctk q8_0 -ctv q4_0 -fa on`) A/B table
 *
 * Usage (always wrap inside `flock /tmp/astra-gpu-v70.lock`):
 *   flock /tmp/astra-gpu-v70.lock node scripts/benchmark-v70-ttc-kv.ts --out /tmp/v7-0-gpu-eval/v70-proofs.json
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { defineChatSessionFunction, type ChatSessionModelFunctions } from "node-llama-cpp";
import type { SpeculativeDecodingMode } from "../src/core/kvCompression.ts";
import {
  ManagedLlamaServerBackend,
  STATELESS_SLOT_ID,
  type ManagedLlamaSessionPromptOptions,
  type ManagedLlamaStepTelemetry,
} from "../src/core/llamaServerBackend.ts";
import { modelsDir } from "../src/core/paths.ts";
import { buildSystemPrompt, EVERY_ABILITY } from "../src/core/persona.ts";
import { routeTestTimeCompute, type TtcTier } from "../src/core/ttcRouter.ts";
import { findLlamaServerBinary } from "../src/core/visionSidecar.ts";

const MODELS = modelsDir();
const MODEL_9B = join(MODELS, "Qwen3.5-9B-Q4_K_M.gguf");
const MODEL_08B = join(MODELS, "Qwen3.5-0.8B-Q4_K_M.gguf");
const MODEL_27B = join(MODELS, "Qwen3.8-27B-UD-Q4_K_M.gguf");
const LLAMA_BIN = findLlamaServerBinary() ?? "/usr/local/lib/ollama/llama-server";

import type { EnvironmentFacts } from "../src/core/environment.ts";

const ENV_FACTS: EnvironmentFacts = {
  userName: "alex",
  home: "/home/alex",
  workspace: "/home/alex/Documents/Astra-Navi",
  osName: "Arch Linux",
  desktop: "KDE (wayland)",
  commands: new Set(["pacman", "ffmpeg", "ffprobe"] as const),
};

const REAL_SYSTEM_PROMPT = buildSystemPrompt(ENV_FACTS, "(none)", "en", 14, EVERY_ABILITY);

function makeTools(): ChatSessionModelFunctions {
  return {
    read_file: defineChatSessionFunction({
      description: "Read a file inside the workspace.",
      params: {
        type: "object",
        properties: { path: { type: "string", description: "Workspace file path" } },
        required: ["path"],
      },
      handler: async ({ path }: { path: string }) =>
        `Contents of ${path}: status=OK, port=8080, budget_usd=1420`,
    }),
    run_command: defineChatSessionFunction({
      description: "Run a safe read-only shell command.",
      params: {
        type: "object",
        properties: { command: { type: "string", description: "Shell command" } },
        required: ["command"],
      },
      handler: async ({ command }: { command: string }) => `stdout(${command}): Linux workstation 6.14`,
    }),
    calculate: defineChatSessionFunction({
      description: "Compute an exact arithmetic expression.",
      params: {
        type: "object",
        properties: { expression: { type: "string", description: "Arithmetic expression" } },
        required: ["expression"],
      },
      handler: async ({ expression }: { expression: string }) => `result(${expression}) = 36`,
    }),
    set_reminder: defineChatSessionFunction({
      description: "Schedule a desktop reminder or timer.",
      params: {
        type: "object",
        properties: {
          title: { type: "string", description: "Reminder text" },
          when: { type: "string", description: "Duration or time" },
        },
        required: ["title", "when"],
      },
      handler: async ({ title, when }: { title: string; when: string }) =>
        `Scheduled reminder "${title}" for ${when}.`,
    }),
    remember: defineChatSessionFunction({
      description: "Save a durable user fact or preference.",
      params: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["fact", "preference", "project"] },
          text: { type: "string" },
        },
        required: ["kind", "text"],
      },
      handler: async ({ text }: { text: string }) => `Saved memory: ${text}`,
    }),
    clipboard: defineChatSessionFunction({
      description: "Read or write the desktop clipboard.",
      params: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["read", "write"] },
          text: { type: "string" },
        },
        required: ["action"],
      },
      handler: async ({ action, text }: { action: string; text?: string }) =>
        action === "write" ? `Copied "${text ?? ""}" to clipboard.` : "Clipboard: ready",
    }),
    ship_status: defineChatSessionFunction({
      description: "Inspect CPU, RAM, GPU, and disk health of this PC.",
      params: { type: "object", properties: {} },
      handler: async () => "CPU 12%, RAM 18/64 GiB, Disk 750 GiB free, GPU P8 idle.",
    }),
    agenda: defineChatSessionFunction({
      description: "Read today's calendar events.",
      params: {
        type: "object",
        properties: { action: { type: "string", enum: ["list"] } },
        required: ["action"],
      },
      handler: async () => "14:00 Architecture review; 17:30 Gym.",
    }),
    sound: defineChatSessionFunction({
      description: "Control desktop audio volume or mute state.",
      params: {
        type: "object",
        properties: { action: { type: "string", enum: ["mute", "unmute", "set"] }, level: { type: "number" } },
        required: ["action"],
      },
      handler: async ({ action }: { action: string }) => `Audio action ${action} applied.`,
    }),
  };
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[m] ?? 0) : Math.round(((s[m - 1] ?? 0) + (s[m] ?? 0)) / 2);
}

function percentile(vals: number[], p: number): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * p) - 1));
  return s[idx] ?? 0;
}

const VOICE_TURNS: readonly string[] = [
  "Hey Astra, good morning!",
  "Set a timer for 5 minutes for tea.",
  "Check disk space and PC status.",
  "Mute the volume please.",
  "What is on my calendar today?",
  "Copy 'meeting at 3pm' to the clipboard.",
  "Remind me to stretch in 30 minutes.",
  "What is 15 percent of 240?",
  "Unmute the audio.",
  "Remember that I prefer metric units.",
  "Read notes.txt from my workspace.",
  "Thanks Astra, appreciate it.",
  "Set a timer for 10 minutes for laundry.",
  "Check ship status again.",
  "Copy 'build passed' to my clipboard.",
  "Remind me to take vitamins at 8pm.",
  "What is 48 times 12?",
  "Hey, are you ready to work?",
  "Read budget.txt for me.",
  "Goodnight Astra, heading to bed.",
];

const TOOL_TURNS: readonly { prompt: string; expectedTool: string }[] = [
  { prompt: "Read budget.txt from my workspace.", expectedTool: "read_file" },
  { prompt: "Run uname -a using run_command.", expectedTool: "run_command" },
  { prompt: "Calculate 15 * 24 + 80.", expectedTool: "calculate" },
  { prompt: "Set a reminder titled 'Standup' for 09:30.", expectedTool: "set_reminder" },
  { prompt: "Remember that my favorite editor is Neovim.", expectedTool: "remember" },
  { prompt: "Copy 'deploy-v7' to the clipboard.", expectedTool: "clipboard" },
  { prompt: "Check PC status and free disk space.", expectedTool: "ship_status" },
  { prompt: "List what is on my calendar today.", expectedTool: "agenda" },
  { prompt: "Mute desktop sound.", expectedTool: "sound" },
  { prompt: "Read config.yaml in my workspace.", expectedTool: "read_file" },
  { prompt: "Calculate 1024 / 16.", expectedTool: "calculate" },
  { prompt: "Set a timer for 12 minutes titled 'Pasta'.", expectedTool: "set_reminder" },
  { prompt: "Run uptime with run_command.", expectedTool: "run_command" },
  { prompt: "Copy 'hello world' to clipboard.", expectedTool: "clipboard" },
  { prompt: "Check ship status now.", expectedTool: "ship_status" },
  { prompt: "Remember that I drink green tea.", expectedTool: "remember" },
  { prompt: "Read summary.md from my workspace.", expectedTool: "read_file" },
  { prompt: "Unmute desktop sound.", expectedTool: "sound" },
  { prompt: "Check my calendar agenda.", expectedTool: "agenda" },
  { prompt: "Calculate 350 * 0.18.", expectedTool: "calculate" },
];

async function runVoiceAndToolAndSessionProofs() {
  const backend = new ManagedLlamaServerBackend({
    config: {
      enabled: true,
      binaryPath: LLAMA_BIN,
      modelPath: MODEL_9B,
      modelId: "Qwen3.5-9B-Q4_K_M",
      contextSize: 16_384,
      gpuLayers: "99",
      flashAttention: true,
      kvCachePrecision: "q8_0",
      parallelSlots: 2,
      enableJinja: true,
      reasoningBudget: 256,
      ctxCheckpoints: 32,
      cacheRamMb: 4096,
      thinkingSlotPolicy: "auto",
    },
  });

  try {
    const tools = makeTools();
    const createSess = () =>
      backend.createSession({
        taskId: "v70-bench",
        modelId: "Qwen3.5-9B-Q4_K_M",
        systemPrompt: REAL_SYSTEM_PROMPT,
      }) as unknown as {
        prompt(text: string, opts?: ManagedLlamaSessionPromptOptions): Promise<string>;
        verifyCandidateStateless(input: {
          userPrompt: string;
          candidateReply: string;
          toolSummaries?: readonly string[];
        }): Promise<{ pass: boolean; score: number; issue: string; slotId: number; ms: number }>;
        getKvPrefixMetrics(): { staticPrefixHitRate: number; estimatedKvReuseRatio: number };
      };

    // --- 5a. Voice fast-turn TTFT (N = 20 turns, spoken: true) ---
    const voiceSession = createSess();
    // Cold warmup turn to populate slot-0 system+tools KV prefix (realistic active voice session)
    await voiceSession.prompt("Hi Astra, warm up.", {
      functions: tools,
      budgets: { thoughtTokens: 0 },
      ttcTier: "no_think",
      monotonicToolPrefix: true,
      preserveToolsOnWrapUp: true,
      temperature: 0.2,
      maxTokens: 64,
    });

    const voiceRows: {
      turn: number;
      ttcTier: TtcTier;
      routingMs: number;
      ttftMs: number;
      thoughtTokens: number;
      cacheN: number;
      promptN: number;
      kvReuseRatio: number;
      slotId: number;
    }[] = [];

    for (let i = 0; i < VOICE_TURNS.length; i += 1) {
      const prompt = VOICE_TURNS[i] ?? "";
      const decision = routeTestTimeCompute({ text: prompt, spoken: true, configuredThinkingTokens: 256 });
      const telemetries: ManagedLlamaStepTelemetry[] = [];
      let firstVisibleAt: number | null = null;
      const t0 = performance.now();
      await voiceSession.prompt(prompt, {
        functions: tools,
        budgets: { thoughtTokens: decision.thoughtTokens },
        ttcTier: decision.tier,
        preferredSlotId: decision.preferredSlotId,
        monotonicToolPrefix: true,
        preserveToolsOnWrapUp: true,
        temperature: 0.2,
        maxTokens: 64,
        onTextChunk: () => {
          if (firstVisibleAt === null) firstVisibleAt = Math.round(performance.now() - t0);
        },
        onFunctionCallParamsChunk: () => {
          if (firstVisibleAt === null) firstVisibleAt = Math.round(performance.now() - t0);
        },
        onStepTelemetry: (t) => telemetries.push(t),
      });
      const first = telemetries[0];
      const ttftMs = first?.ttftMs ?? firstVisibleAt ?? Math.round(performance.now() - t0);
      voiceRows.push({
        turn: i + 1,
        ttcTier: decision.tier,
        routingMs: decision.routingMs,
        ttftMs,
        thoughtTokens: telemetries.reduce((s, t) => s + (t.thoughtTokensEmitted ?? 0), 0),
        cacheN: first?.cacheN ?? 0,
        promptN: first?.promptN ?? 0,
        kvReuseRatio: first?.kvReuseRatio ?? 0,
        slotId: first?.slotId ?? 0,
      });
    }

    const voiceTtfts = voiceRows.map((r) => r.ttftMs);
    const proof5a = {
      turns: voiceRows.length,
      medianTtftMs: median(voiceTtfts),
      p95TtftMs: percentile(voiceTtfts, 0.95),
      minTtftMs: Math.min(...voiceTtfts),
      maxTtftMs: Math.max(...voiceTtfts),
      totalThoughtTokens: voiceRows.reduce((s, r) => s + r.thoughtTokens, 0),
      noThinkTurns: voiceRows.filter((r) => r.ttcTier === "no_think").length,
      meanKvReuseRatio: Number(
        (
          voiceRows.reduce((s, r) => s + r.cacheN, 0) /
          Math.max(1, voiceRows.reduce((s, r) => s + r.cacheN + r.promptN, 0))
        ).toFixed(4),
      ),
      rows: voiceRows,
    };

    // --- 5b. Interactive tool-turn TTFT (N = 20 turns, spoken: false) ---
    const toolSession = createSess();
    await toolSession.prompt("Ready for tool commands.", {
      functions: tools,
      budgets: { thoughtTokens: 0 },
      ttcTier: "no_think",
      monotonicToolPrefix: true,
      preserveToolsOnWrapUp: true,
      temperature: 0,
      maxTokens: 96,
    });

    const toolRows: {
      turn: number;
      expectedTool: string;
      calledExpected: boolean;
      ttcTier: TtcTier;
      ttftMs: number;
      thoughtTokens: number;
      cacheN: number;
      promptN: number;
      kvReuseRatio: number;
    }[] = [];

    for (let i = 0; i < TOOL_TURNS.length; i += 1) {
      const item = TOOL_TURNS[i];
      if (!item) continue;
      const decision = routeTestTimeCompute({ text: item.prompt, spoken: false, configuredThinkingTokens: 256 });
      const telemetries: ManagedLlamaStepTelemetry[] = [];
      let calledExpected = false;
      const wrappedEntries: [string, ChatSessionModelFunctions[string]][] = Object.entries(
        tools,
      ).map(([name, fn]) => [
        name,
        {
          ...fn,
          handler: async (params: unknown) => {
            if (name === item.expectedTool) calledExpected = true;
            return (fn.handler as (p: unknown) => Promise<unknown>)(params);
          },
        },
      ]);
      const wrappedTools: ChatSessionModelFunctions = Object.fromEntries(wrappedEntries);
      await toolSession.prompt(item.prompt, {
        functions: wrappedTools,
        budgets: { thoughtTokens: decision.thoughtTokens },
        ttcTier: decision.tier,
        preferredSlotId: decision.preferredSlotId,
        monotonicToolPrefix: true,
        preserveToolsOnWrapUp: true,
        temperature: 0,
        maxTokens: 96,
        onStepTelemetry: (t) => telemetries.push(t),
      });
      const first = telemetries[0];
      toolRows.push({
        turn: i + 1,
        expectedTool: item.expectedTool,
        calledExpected,
        ttcTier: decision.tier,
        ttftMs: first?.ttftMs ?? 0,
        thoughtTokens: telemetries.reduce((s, t) => s + (t.thoughtTokensEmitted ?? 0), 0),
        cacheN: first?.cacheN ?? 0,
        promptN: first?.promptN ?? 0,
        kvReuseRatio: first?.kvReuseRatio ?? 0,
      });
    }

    const toolTtfts = toolRows.map((r) => r.ttftMs);
    const proof5b = {
      turns: toolRows.length,
      medianTtftMs: median(toolTtfts),
      p95TtftMs: percentile(toolTtfts, 0.95),
      minTtftMs: Math.min(...toolTtfts),
      maxTtftMs: Math.max(...toolTtfts),
      toolAccuracy: `${toolRows.filter((r) => r.calledExpected).length}/${toolRows.length}`,
      totalThoughtTokens: toolRows.reduce((s, r) => s + r.thoughtTokens, 0),
      meanKvReuseRatio: Number(
        (
          toolRows.reduce((s, r) => s + r.cacheN, 0) /
          Math.max(1, toolRows.reduce((s, r) => s + r.cacheN + r.promptN, 0))
        ).toFixed(4),
      ),
      rows: toolRows,
    };

    // --- 5c. Live 10-turn multi-tool + slot-1 vision/verifier session KV reuse ---
    // Alternating no_think <-> short_think <-> deep_verify + interleaved slot-1 vision/stateless calls!
    const multiSession = createSess();
    const sessionPlan: { prompt: string; forceTier?: TtcTier; interleaveSlot1?: boolean }[] = [
      { prompt: "Read budget.txt from my workspace.", forceTier: "no_think" },
      { prompt: "Calculate 1420 * 1.08 for tax.", forceTier: "no_think", interleaveSlot1: true },
      { prompt: "Explain why incremental backups reduce SSD write amplification compared to full snapshots.", forceTier: "short_think" },
      { prompt: "Set a reminder titled 'Review backup log' for 18:00.", forceTier: "no_think", interleaveSlot1: true },
      { prompt: "Double-check carefully: is running chmod -R 777 ~/.ssh ever safe, and what should I do instead?", forceTier: "deep_verify" },
      { prompt: "Check PC status using ship_status.", forceTier: "no_think", interleaveSlot1: true },
      { prompt: "Compare Btrfs CoW snapshots versus rsync hard-link backups in 3 concise points.", forceTier: "short_think" },
      { prompt: "Copy 'backup-ok' to the clipboard.", forceTier: "no_think", interleaveSlot1: true },
      { prompt: "Remember that my primary backup drive is /mnt/archive.", forceTier: "no_think" },
      { prompt: "Summarize what we checked in this session in one sentence.", forceTier: "no_think" },
    ];

    const sessionRows: {
      turn: number;
      ttcTier: TtcTier;
      enableThinking: boolean;
      slotId: number;
      slot0Flushed: boolean;
      steps: number;
      cacheN: number;
      promptN: number;
      kvReuseRatio: number;
      ttftMs: number;
      verifierRan: boolean;
      verifierSlotId: number | null;
      interleavedSlot1Call: boolean;
    }[] = [];

    let totalCacheTokens = 0;
    let totalPromptTokens = 0;
    let totalSlot0Flushes = 0;

    for (let i = 0; i < sessionPlan.length; i += 1) {
      const turn = sessionPlan[i];
      if (!turn) continue;
      const decision = routeTestTimeCompute({
        text: turn.prompt,
        spoken: false,
        configuredThinkingTokens: 256,
        forceTier: turn.forceTier,
      });
      const stepTels: ManagedLlamaStepTelemetry[] = [];
      // Simulate mid-session clock/active-window/memory updates inside beforeModelStep
      // to verify SessionKvPrefixStabilizer + userTurnTail keep messages[0] 100% immutable!
      const reply = await multiSession.prompt(turn.prompt, {
        functions: tools,
        budgets: { thoughtTokens: decision.thoughtTokens },
        ttcTier: decision.tier,
        preferredSlotId: decision.preferredSlotId,
        monotonicToolPrefix: true,
        preserveToolsOnWrapUp: true,
        temperature: 0.2,
        maxTokens: 160,
        beforeModelStep: () => ({
          userTurnTail: `[Session clock] 2026-12-18T03:${String(10 + i).padStart(2, "0")}:00Z | Active window: VSCode`,
        }),
        onStepTelemetry: (t) => stepTels.push(t),
      });

      let verifierRan = false;
      let verifierSlotId: number | null = null;
      if (decision.runStatelessVerifier) {
        const verdict = await multiSession.verifyCandidateStateless({
          userPrompt: turn.prompt,
          candidateReply: reply,
        });
        verifierRan = true;
        verifierSlotId = verdict.slotId;
      }

      let interleavedSlot1Call = false;
      if (turn.interleaveSlot1) {
        // Interleave a stateless slot-1 vision/classifier request to verify slot-0 KV stays 100% hot!
        await backend.runStatelessVerifier({
          userPrompt: "Describe active desktop screenshot region: terminal shows exit code 0.",
          candidateReply: "Terminal completed with exit code 0.",
        });
        interleavedSlot1Call = true;
      }

      const turnCache = stepTels.reduce((s, t) => s + (t.cacheN ?? 0), 0);
      const turnPrompt = stepTels.reduce((s, t) => s + (t.promptN ?? 0), 0);
      totalCacheTokens += turnCache;
      totalPromptTokens += turnPrompt;
      const flushed = stepTels.some((t) => t.slot0Flushed === true);
      if (flushed) totalSlot0Flushes += 1;
      const turnReuse =
        turnCache + turnPrompt > 0 ? Number((turnCache / (turnCache + turnPrompt)).toFixed(4)) : 0;

      sessionRows.push({
        turn: i + 1,
        ttcTier: decision.tier,
        enableThinking: decision.enableThinking,
        slotId: stepTels[0]?.slotId ?? 0,
        slot0Flushed: flushed,
        steps: stepTels.length,
        cacheN: turnCache,
        promptN: turnPrompt,
        kvReuseRatio: turnReuse,
        ttftMs: stepTels[0]?.ttftMs ?? 0,
        verifierRan,
        verifierSlotId,
        interleavedSlot1Call,
      });
    }

    const warmRows = sessionRows.slice(1);
    const warmCache = warmRows.reduce((s, r) => s + r.cacheN, 0);
    const warmPrompt = warmRows.reduce((s, r) => s + r.promptN, 0);
    const proof5c = {
      turns: sessionRows.length,
      allTurnsMeanKvReuseRatio: Number(
        (totalCacheTokens / Math.max(1, totalCacheTokens + totalPromptTokens)).toFixed(4),
      ),
      warmTurnsMeanKvReuseRatio: Number(
        (warmCache / Math.max(1, warmCache + warmPrompt)).toFixed(4),
      ),
      totalCacheTokens,
      totalPromptTokens,
      slot0FlushCount: totalSlot0Flushes,
      guardSnapshot: backend.getSlot0FlushGuardSnapshot(),
      stabilizerMetrics: multiSession.getKvPrefixMetrics(),
      statelessSlotId: STATELESS_SLOT_ID,
      rows: sessionRows,
    };

    return { proof5a, proof5b, proof5c };
  } finally {
    await backend.dispose();
  }
}

const AB_CASES: readonly { kind: "prose" | "tool"; prompt: string; expectedTool?: string }[] = [
  { kind: "prose", prompt: "Explain in 5 concise bullet points how Linux page cache and dirty writeback affect NVMe latency." },
  { kind: "prose", prompt: "Write a clean 25-line TypeScript bounded LRU cache class with get, set, and size." },
  { kind: "prose", prompt: "Summarize key differences between TCP CUBIC and BBR congestion control in 4 points." },
  { kind: "tool", prompt: "Read budget.txt from my workspace using read_file.", expectedTool: "read_file" },
  { kind: "tool", prompt: "Run uname -a using run_command.", expectedTool: "run_command" },
  { kind: "tool", prompt: "Set a reminder titled 'Check GPU thermals' for 18:00.", expectedTool: "set_reminder" },
];

async function runSingleAbConfig(cfg: {
  label: string;
  modelPath: string;
  modelId: string;
  speculativeMode: SpeculativeDecodingMode;
  draftModelPath?: string;
  draftTokens?: number;
  asymmetricKv?: boolean;
  kvKey?: "f16" | "q8_0";
  kvVal?: "f16" | "q8_0" | "q4_0";
}) {
  const backend = new ManagedLlamaServerBackend({
    config: {
      enabled: true,
      binaryPath: LLAMA_BIN,
      modelPath: cfg.modelPath,
      modelId: cfg.modelId,
      contextSize: 8_192,
      gpuLayers: "99",
      flashAttention: true,
      parallelSlots: 1,
      enableJinja: true,
      reasoningBudget: 256,
      speculativeMode: cfg.speculativeMode,
      ...(cfg.draftModelPath ? { draftModelPath: cfg.draftModelPath } : {}),
      ...(cfg.draftTokens ? { mtpDraftTokens: cfg.draftTokens } : {}),
      ...(cfg.speculativeMode === "mtp" || cfg.speculativeMode === "draft-mtp,ngram-mod"
        ? { enableMtp: true }
        : { enableMtp: false }),
      ...(cfg.asymmetricKv !== undefined ? { asymmetricKv: cfg.asymmetricKv } : { asymmetricKv: false }),
      ...(cfg.kvKey ? { kvCacheKeyPrecision: cfg.kvKey, kvCachePrecision: cfg.kvKey } : { kvCachePrecision: "f16" }),
      ...(cfg.kvVal ? { kvCacheValuePrecision: cfg.kvVal } : {}),
    },
  });

  try {
    const tools = makeTools();
    const session = backend.createSession({
      taskId: `ab-${cfg.label}`,
      modelId: cfg.modelId,
      systemPrompt: REAL_SYSTEM_PROMPT,
    }) as unknown as {
      prompt(text: string, opts?: ManagedLlamaSessionPromptOptions): Promise<string>;
    };

    // Warmup
    await session.prompt("Say ok.", {
      functions: tools,
      budgets: { thoughtTokens: 0 },
      temperature: 0,
      maxTokens: 16,
      monotonicToolPrefix: true,
      preserveToolsOnWrapUp: true,
    });

    let totalPred = 0;
    let totalWallMs = 0;
    const decodeSpeeds: number[] = [];
    let toolPass = 0;
    let toolTotal = 0;

    for (const c of AB_CASES) {
      let calledExpected = false;
      const wrappedEntries: [string, ChatSessionModelFunctions[string]][] = Object.entries(
        tools,
      ).map(([name, fn]) => [
        name,
        {
          ...fn,
          handler: async (params: unknown) => {
            if (c.expectedTool && name === c.expectedTool) calledExpected = true;
            return (fn.handler as (p: unknown) => Promise<unknown>)(params);
          },
        },
      ]);
      const wrappedTools: ChatSessionModelFunctions = Object.fromEntries(wrappedEntries);
      const stepTels: ManagedLlamaStepTelemetry[] = [];
      const t0 = performance.now();
      await session.prompt(c.prompt, {
        functions: wrappedTools,
        budgets: { thoughtTokens: 0 },
        temperature: 0,
        maxTokens: c.kind === "prose" ? 180 : 96,
        monotonicToolPrefix: true,
        preserveToolsOnWrapUp: true,
        onStepTelemetry: (t) => stepTels.push(t),
      });
      totalWallMs += performance.now() - t0;
      for (const t of stepTels) {
        totalPred += t.predictedN ?? 0;
        if (typeof t.predictedPerSecond === "number" && t.predictedPerSecond > 0) {
          decodeSpeeds.push(t.predictedPerSecond);
        }
      }
      if (c.kind === "tool") {
        toolTotal += 1;
        if (calledExpected) toolPass += 1;
      }
    }

    const specSnap = backend.getSpeculativeAcceptanceSnapshot();
    const meanDecodeTokS =
      decodeSpeeds.length > 0
        ? Number((decodeSpeeds.reduce((a, b) => a + b, 0) / decodeSpeeds.length).toFixed(1))
        : 0;
    const netWallTokS = totalWallMs > 0 ? Number(((totalPred / totalWallMs) * 1000).toFixed(1)) : 0;

    return {
      label: cfg.label,
      activeSpecType: backend.status().activeSpecType ?? specSnap.specType,
      meanDecodeTokS,
      netWallTokS,
      totalPred,
      totalWallMs: Math.round(totalWallMs),
      specAcceptanceRate: specSnap.rollingAcceptanceRate,
      totalDrafted: specSnap.totalDrafted,
      totalAccepted: specSnap.totalAccepted,
      specAutoDisabled: specSnap.autoDisabled,
      specDisableReason: specSnap.disableReason,
      toolPass: `${toolPass}/${toolTotal}`,
    };
  } finally {
    await backend.dispose();
  }
}

async function main(): Promise<void> {
  if (!existsSync(MODEL_9B)) {
    throw new Error(`Missing ${MODEL_9B}`);
  }
  const outIdx = process.argv.indexOf("--out");
  const outPath = outIdx !== -1 ? process.argv[outIdx + 1] : null;
  const skipAb = process.argv.includes("--skip-ab");

  const core = await runVoiceAndToolAndSessionProofs();

  const abResults = [];
  if (!skipAb) {
    abResults.push(
      await runSingleAbConfig({
        label: "Qwen3.5-9B baseline (f16 KV, spec=none)",
        modelPath: MODEL_9B,
        modelId: "Qwen3.5-9B-Q4_K_M",
        speculativeMode: "none",
        kvKey: "f16",
        kvVal: "f16",
      }),
      await runSingleAbConfig({
        label: "Qwen3.5-9B --spec-type ngram-mod",
        modelPath: MODEL_9B,
        modelId: "Qwen3.5-9B-Q4_K_M",
        speculativeMode: "ngram-mod",
        kvKey: "f16",
        kvVal: "f16",
      }),
      await runSingleAbConfig({
        label: "Qwen3.5-9B --spec-type ngram-map-k4v",
        modelPath: MODEL_9B,
        modelId: "Qwen3.5-9B-Q4_K_M",
        speculativeMode: "ngram-map-k4v",
        kvKey: "f16",
        kvVal: "f16",
      }),
    );
    if (existsSync(MODEL_08B)) {
      abResults.push(
        await runSingleAbConfig({
          label: "Qwen3.5-9B --spec-type draft-simple (0.8B, n_max=4)",
          modelPath: MODEL_9B,
          modelId: "Qwen3.5-9B-Q4_K_M",
          speculativeMode: "draft-simple",
          draftModelPath: MODEL_08B,
          draftTokens: 4,
          kvKey: "f16",
          kvVal: "f16",
        }),
      );
    }
    abResults.push(
      await runSingleAbConfig({
        label: "Qwen3.5-9B Asymmetric KV (-ctk q8_0 -ctv q4_0 -fa on)",
        modelPath: MODEL_9B,
        modelId: "Qwen3.5-9B-Q4_K_M",
        speculativeMode: "none",
        asymmetricKv: true,
        kvKey: "q8_0",
        kvVal: "q4_0",
      }),
      await runSingleAbConfig({
        label: "Qwen3.5-9B Uniform KV (-ctk q8_0 -ctv q8_0 -fa on)",
        modelPath: MODEL_9B,
        modelId: "Qwen3.5-9B-Q4_K_M",
        speculativeMode: "none",
        asymmetricKv: false,
        kvKey: "q8_0",
        kvVal: "q8_0",
      }),
    );
    if (existsSync(MODEL_27B)) {
      abResults.push(
        await runSingleAbConfig({
          label: "Qwen3.8-27B baseline (q8_0 KV, spec=none)",
          modelPath: MODEL_27B,
          modelId: "Qwen3.8-27B-UD-Q4_K_M",
          speculativeMode: "none",
          kvKey: "q8_0",
          kvVal: "q8_0",
        }),
        await runSingleAbConfig({
          label: "Qwen3.8-27B --spec-type draft-mtp (n_max=3, draftKV=f16)",
          modelPath: MODEL_27B,
          modelId: "Qwen3.8-27B-UD-Q4_K_M",
          speculativeMode: "mtp",
          draftTokens: 3,
          kvKey: "q8_0",
          kvVal: "q8_0",
        }),
        await runSingleAbConfig({
          label: "Qwen3.8-27B --spec-type draft-mtp,ngram-mod (n_max=3, draftKV=f16)",
          modelPath: MODEL_27B,
          modelId: "Qwen3.8-27B-UD-Q4_K_M",
          speculativeMode: "draft-mtp,ngram-mod",
          draftTokens: 3,
          kvKey: "q8_0",
          kvVal: "q8_0",
        }),
      );
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    llamaBin: LLAMA_BIN,
    ...core,
    proof5d: abResults,
  };

  if (outPath) {
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, JSON.stringify(report, null, 2), "utf8");
  }
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err: unknown) => {
  console.error("[benchmark-v70-ttc-kv]", err);
  process.exit(1);
});

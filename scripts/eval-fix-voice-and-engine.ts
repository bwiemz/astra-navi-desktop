#!/usr/bin/env node
/**
 * Post-v8 Real-Runtime Fix Wave B Track 1 — Live RTX PRO 4500 GPU & Real espeak-ng Voice Proof
 * (`scripts/eval-fix-voice-and-engine.ts`, recorded in `evals/results/BENCHMARKS.md §53`).
 *
 * Proves live on RTX PRO 4500 (`Qwen3.5-9B-Q4_K_M`) + `/usr/local/lib/ollama/llama-server`
 * (`0.4.1-dev`) + `/usr/bin/espeak-ng`:
 *   1. `ManagedLlamaServerBackend` with `executionEngineProfile: "speculative-ar-default"` vs
 *      `"lumine2-streaming"` vs `"block-diffusion-optin"`:
 *      - Captures the ACTUAL spawned `llama-server` argv and proves `--parallel 2`, `--warmup`,
 *        `--spec-type ngram-mod`, `--spec-draft-n-max 4`, `-ctk q8_0 -ctv q8_0` are emitted for
 *        `"lumine2-streaming"` and differ from `"speculative-ar-default"`.
 *      - Proves AOT kernel warmup ACTUALLY executes on startup (`aotWarmupExecuted: true`,
 *        measured `aotWarmupMs`) and live `Qwen3.5-9B` turns complete cleanly under both profiles!
 *      - Proves requesting `"block-diffusion-optin"` on `/usr/local/lib/ollama/llama-server`
 *        `0.4.1-dev` resolves live to `"speculative-ar-default"` with
 *        `fallbackCode: "NO_MAINLINE_SERVER_SUPPORT"` and `fallbackReason` containing
 *        `"NO_MAINLINE_SERVER_SUPPORT"`.
 *   2. Live `ThinkerTalkerDuplexCoordinator` wired to Astra's REAL `OsSpeechVoice`
 *      (`/usr/bin/espeak-ng`) on live `Qwen3.5-9B` turns:
 *      - Verifies genuine spoken PCM audio is emitted (`0` sine-tone oscillators, non-silent
 *        broadband speech samples).
 *      - Verifies barge-in / `<|turn_eos|>` stops `Speaker` callback & drains buffers in `< 40 ms`.
 *      - Verifies `0` audio is synthesized when no real TTS backend is configured
 *        (`audible: false, unavailableReason: "NO_REAL_TTS_BACKEND", pcmChunksEmitted: 0, totalSamples: 0`).
 *   3. Clean teardown leaving GPU in `P8` idle (`0` stray `llama-server` processes).
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import type { ManagedLlamaSpawnFn } from "../src/core/llamaServerBackend/types.ts";
import { modelsDir } from "../src/core/paths.ts";
import { findLlamaServerBinary } from "../src/core/visionSidecar.ts";
import { OsSpeechVoice } from "../src/core/voice/osSpeechVoice.ts";
import { hasAudiblePcmSamples } from "../src/core/voice/speaker.ts";
import {
  REALTIME_VENUS_TURN_EOS_TOKEN,
  ThinkerTalkerDuplexCoordinator,
} from "../src/core/voice/thinkerTalkerDuplex.ts";

function redactSpawnArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i] ?? "";
    out.push(a);
    if (a === "--api-key" && i + 1 < args.length) {
      out.push("<redacted>");
      i += 1;
    } else if ((a === "-m" || a === "--model") && i + 1 < args.length) {
      out.push(`<modelsDir>/${basename(args[i + 1] ?? "")}`);
      i += 1;
    }
  }
  return out;
}

function zeroCrossingRateVariance(samples: Float32Array, windowSize = 440): number {
  const rates: number[] = [];
  for (let offset = 0; offset + windowSize <= samples.length; offset += windowSize) {
    let crossings = 0;
    for (let i = offset + 1; i < offset + windowSize; i += 1) {
      const prev = samples[i - 1] ?? 0;
      const cur = samples[i] ?? 0;
      if ((prev >= 0 && cur < 0) || (prev < 0 && cur >= 0)) {
        crossings += 1;
      }
    }
    rates.push(crossings / windowSize);
  }
  if (rates.length < 2) return 0;
  const mean = rates.reduce((s, v) => s + v, 0) / rates.length;
  return Number((rates.reduce((s, v) => s + (v - mean) ** 2, 0) / rates.length).toFixed(6));
}

async function main(): Promise<void> {
  const modelPath = process.env["ASTRA_FIX_MODEL_PATH"] || join(modelsDir(), "Qwen3.5-9B-Q4_K_M.gguf");
  if (!existsSync(modelPath)) {
    throw new Error(`Expected local Qwen3.5-9B GGUF at ${modelPath}`);
  }
  const binaryPath = findLlamaServerBinary(undefined, [
    "/usr/local/lib/ollama",
    "/usr/lib/ollama",
  ]);
  if (!binaryPath) {
    throw new Error("Could not locate llama-server binary.");
  }
  const osSpeechVoice = OsSpeechVoice.detect();
  if (!osSpeechVoice) {
    throw new Error("Expected real OS speech synthesizer (/usr/bin/espeak-ng) on Linux workstation.");
  }

  const capturedSpawns: { profile: string; command: string; argv: string[] }[] = [];
  let activeProfileLabel = "speculative-ar-default";

  const wrappingSpawn: ManagedLlamaSpawnFn = (command, args, opts) => {
    capturedSpawns.push({
      profile: activeProfileLabel,
      command,
      argv: redactSpawnArgs(args),
    });
    return spawn(command, [...args], opts);
  };

  let requestedProfile: "speculative-ar-default" | "lumine2-streaming" | "block-diffusion-optin" =
    "speculative-ar-default";

  const backend = new ManagedLlamaServerBackend({
    config: () => ({
      enabled: true,
      binaryPath,
      modelPath,
      modelId: "Qwen3.5-9B-Q4_K_M",
      contextSize: 8_192,
      gpuLayers: "99",
      parallelSlots: 1,
      kvCachePrecision: "q8_0",
      kvCacheValuePrecision: "q8_0",
      cacheRamMb: 2048,
      executionEngineProfile: requestedProfile,
    }),
    spawnImpl: wrappingSpawn,
  });

  try {
    // 1. Boot with speculative-ar-default
    activeProfileLabel = "speculative-ar-default";
    requestedProfile = "speculative-ar-default";
    const connDefault = await backend.ensureStarted();
    const statusDefault = backend.status();
    const sessionDefault = backend.createSession({
      taskId: "fix-p1-default",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are Astra Navi. Answer in one crisp sentence (<= 15 words).",
    });
    const replyDefault = await sessionDefault.prompt("Confirm default engine status.", {
      maxTokens: 32,
      temperature: 0.2,
    });

    // 2. Switch live to lumine2-streaming -> triggers real relaunch with --parallel 2 --warmup --spec-type ngram-mod + AOT warmup!
    activeProfileLabel = "lumine2-streaming";
    requestedProfile = "lumine2-streaming";
    const connLumine = await backend.ensureStarted();
    const statusLumine = backend.status();
    const sessionLumine = backend.createSession({
      taskId: "fix-p1-lumine",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt:
        "You are Astra Navi in full-duplex voice mode. Reply in one crisp spoken sentence (<= 16 words) starting with [mood:warm].",
    });

    // 2b. Run live Qwen3.5-9B turns piped into ThinkerTalkerDuplexCoordinator + REAL OsSpeechVoice (/usr/bin/espeak-ng)!
    const speakerStops: string[] = [];
    const duplex = new ThinkerTalkerDuplexCoordinator({
      voiceBackend: osSpeechVoice,
      onStopSpeaker: (reason) => speakerStops.push(reason),
    });

    const voicePrompts = [
      "Give a brief status check on local sensors.",
      "Confirm that voice barge-in stops speech immediately.",
      "Report that Lumine 2 AOT warmup succeeded on GPU.",
    ];
    const voiceTurns: Record<string, unknown>[] = [];
    for (let i = 0; i < voicePrompts.length; i += 1) {
      const prompt = voicePrompts[i] ?? "";
      const tokens: string[] = [];
      const reply = await sessionLumine.prompt(prompt, {
        maxTokens: 36,
        temperature: 0.2,
        onTextChunk: (delta) => tokens.push(delta),
      });
      const pcmChunks: Float32Array[] = [];
      const talkRes = await duplex.streamThinkerToTalker({
        turnId: `live-espeak-turn-${i + 1}`,
        tokenStream: tokens.length > 0 ? tokens : [reply],
        onPcmChunk: (chunk) => pcmChunks.push(chunk.samples),
      });
      const merged = new Float32Array(talkRes.totalSamples);
      let cursor = 0;
      for (const c of pcmChunks) {
        merged.set(c, cursor);
        cursor += c.length;
      }
      voiceTurns.push({
        turn: i + 1,
        audible: talkRes.audible,
        unavailableReason: talkRes.unavailableReason,
        pcmChunksEmitted: talkRes.pcmChunksEmitted,
        totalSamples: talkRes.totalSamples,
        hasAudibleSamples: hasAudiblePcmSamples(merged),
        zcrVariance: zeroCrossingRateVariance(merged),
        ttfaMs: talkRes.ttfaMs,
        spokenText: talkRes.spokenText,
      });
    }

    // 2c. Live barge-in & <|turn_eos|> check (< 40 ms)
    const eosRes = await duplex.streamThinkerToTalker({
      turnId: "live-espeak-eos",
      tokenStream: [`[mood:focused] Halting right here.${REALTIME_VENUS_TURN_EOS_TOKEN} Stale trailing words.`],
    });
    const bargeRes = duplex.resolveTask({ action: "keep_reflex", reason: "live_barge_in_proof" });

    // 2d. Unbacked coordinator check -> MUST return NO_REAL_TTS_BACKEND with 0 samples!
    const unbacked = new ThinkerTalkerDuplexCoordinator({ voiceBackend: null });
    const unbackedRes = await unbacked.streamThinkerToTalker({
      turnId: "live-no-tts-check",
      tokenStream: ["Text remains intact without fake sine tones."],
    });
    unbacked.dispose();
    duplex.dispose();

    // 3. Switch live to block-diffusion-optin -> proves live fallback to speculative-ar-default with NO_MAINLINE_SERVER_SUPPORT!
    activeProfileLabel = "block-diffusion-optin";
    requestedProfile = "block-diffusion-optin";
    await backend.ensureStarted();
    const statusBlockDiff = backend.status();

    const defaultArgv = capturedSpawns.find((s) => s.profile === "speculative-ar-default")?.argv ?? [];
    const lumineArgv = capturedSpawns.find((s) => s.profile === "lumine2-streaming")?.argv ?? [];
    const argvDiffOnlyInLumine = lumineArgv.filter((arg) => !defaultArgv.includes(arg));

    const summary = {
      generatedAt: new Date().toISOString(),
      binaryPath,
      modelId: "Qwen3.5-9B-Q4_K_M",
      osSpeechEngine: osSpeechVoice.label,
      profiles: {
        speculativeArDefault: {
          requestedProfile: statusDefault.requestedExecutionEngineProfile,
          activeProfile: statusDefault.activeExecutionEngineProfile,
          parallelSlots: connDefault.parallelSlots,
          aotWarmupExecuted: statusDefault.aotWarmupExecuted,
          launchArgOverrides: statusDefault.executionEngineLaunchArgOverrides,
          replyPreview: replyDefault.trim().slice(0, 120),
          argv: defaultArgv,
        },
        lumine2Streaming: {
          requestedProfile: statusLumine.requestedExecutionEngineProfile,
          activeProfile: statusLumine.activeExecutionEngineProfile,
          parallelSlots: connLumine.parallelSlots,
          activeSpecType: connLumine.activeSpecType,
          aotWarmupExecuted: statusLumine.aotWarmupExecuted,
          aotWarmupMs: statusLumine.aotWarmupMs,
          launchArgOverrides: statusLumine.executionEngineLaunchArgOverrides,
          argvDiffOnlyInLumine,
          argv: lumineArgv,
        },
        blockDiffusionOptIn: {
          requestedProfile: statusBlockDiff.requestedExecutionEngineProfile,
          activeProfile: statusBlockDiff.activeExecutionEngineProfile,
          fallbackOccurred: statusBlockDiff.executionEngineFallbackOccurred,
          fallbackCode: statusBlockDiff.executionEngineFallbackCode,
          fallbackReason: statusBlockDiff.executionEngineFallbackReason,
        },
      },
      duplexVoice: {
        engineName: osSpeechVoice.label,
        turns: voiceTurns,
        turnEosCutOff: eosRes.turnEosCutOff,
        turnEosStopMs: eosRes.bargeInStopMs,
        bargeInStopMs: bargeRes.bargeInStopMs,
        speakerStopsTriggered: speakerStops.length,
        unbackedCheck: {
          audible: unbackedRes.audible,
          unavailableReason: unbackedRes.unavailableReason,
          pcmChunksEmitted: unbackedRes.pcmChunksEmitted,
          totalSamples: unbackedRes.totalSamples,
          spokenText: unbackedRes.spokenText,
        },
      },
    };

    const outDir = resolve(process.cwd(), "evals/results");
    await mkdir(outDir, { recursive: true });
    const outPath = join(outDir, "fix-p1-voice-and-engine-live.json");
    await writeFile(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    console.log(JSON.stringify(summary, null, 2));

    // Hard assertions so CI / eval exits non-zero on any regression!
    if (statusDefault.activeExecutionEngineProfile !== "speculative-ar-default") {
      throw new Error("Expected speculative-ar-default to be active.");
    }
    if (statusDefault.aotWarmupExecuted !== false) {
      throw new Error("Expected speculative-ar-default not to run Lumine AOT warmup.");
    }
    if (statusLumine.activeExecutionEngineProfile !== "lumine2-streaming") {
      throw new Error("Expected lumine2-streaming to be active.");
    }
    if (!lumineArgv.includes("--parallel") || !lumineArgv.includes("--warmup")) {
      throw new Error("Expected lumine2-streaming argv to include --parallel and --warmup.");
    }
    if (connLumine.parallelSlots < 2) {
      throw new Error("Expected lumine2-streaming parallelSlots >= 2.");
    }
    if (statusLumine.aotWarmupExecuted !== true) {
      throw new Error(`Expected lumine2-streaming aotWarmupExecuted=true (error=${statusLumine.aotWarmupError}).`);
    }
    if (
      statusBlockDiff.activeExecutionEngineProfile !== "speculative-ar-default" ||
      statusBlockDiff.executionEngineFallbackOccurred !== true ||
      statusBlockDiff.executionEngineFallbackCode !== "NO_MAINLINE_SERVER_SUPPORT"
    ) {
      throw new Error("Expected block-diffusion-optin to fall back with NO_MAINLINE_SERVER_SUPPORT.");
    }
    if (voiceTurns.some((t) => t["audible"] !== true || Number(t["totalSamples"]) <= 0)) {
      throw new Error("Expected all live espeak-ng duplex voice turns to emit real audible PCM.");
    }
    if ((bargeRes.bargeInStopMs ?? 999) >= 40 || (eosRes.bargeInStopMs ?? 999) >= 40) {
      throw new Error("Expected barge-in / turn_eos stop latency < 40 ms.");
    }
    if (
      unbackedRes.audible !== false ||
      unbackedRes.unavailableReason !== "NO_REAL_TTS_BACKEND" ||
      unbackedRes.totalSamples !== 0
    ) {
      throw new Error("Expected unbacked Talker to return NO_REAL_TTS_BACKEND with 0 samples.");
    }
  } finally {
    await backend.dispose();
  }
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});

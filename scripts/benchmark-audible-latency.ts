/**
 * Measures real end-to-end audible spoken response latency across locally cached models:
 *   EOS -> first visible LLM token -> first speakable clause -> Kokoro-82M ONNX synthesis
 *   -> first non-silent PCM16 audio frame.
 *
 * Uses Astra's real `ManagedLlamaServerBackend`, `OnnxVoice` (`Kokoro-82M-v1.0-ONNX` q8 CPU),
 * `splitStreamingClauses`, `floatToPcm16le`, and `hasAudiblePcmSamples`. Never downloads weights
 * and never writes private user home paths into the output JSON.
 *
 * Usage:
 *   node scripts/benchmark-audible-latency.ts [--models qwen3.5-4b,qwen3.5-9b,...] [--out evals/results/raw/p2-2-audible-latency-rtx-pro-4500.json]
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import { resolveBrain, type BrainChoice } from "../src/core/models.ts";
import { modelsDir } from "../src/core/paths.ts";
import { OnnxVoice, splitStreamingClauses } from "../src/core/voice/onnxVoice.ts";
import { floatToPcm16le } from "../src/core/voice/pcm16.ts";
import { hasAudiblePcmSamples } from "../src/core/voice/speaker.ts";

const DEFAULT_MODELS: readonly BrainChoice[] = [
  "qwen3.5-4b",
  "qwen3.5-9b",
  "qwen3.6-35b-a3b-moe",
  "qwen4-35b-a3b-moe",
];

const SYSTEM_PROMPT =
  "You are Astra, a crisp, truthful, warm desktop companion. Answer spoken questions directly in one or two short natural sentences with no markdown, bullet lists, or emoji.";

const WARMUP_PROMPT = "Say hello in one brief sentence.";

const MEASURED_PROMPTS: readonly string[] = [
  "Good morning! Are you ready to help me plan today?",
  "Give me a quick one-sentence tip for staying focused while coding.",
  "What is the difference between RAM and VRAM in one short sentence?",
  "I just spilled a little coffee on my desk — say something reassuring and practical.",
  "Briefly explain why unit tests help catch regressions.",
  "Suggest one relaxing song vibe for a late-night coding session.",
  "What is 144 divided by 12, and check your answer briefly?",
  "Remind me to stretch after finishing this pull request in one friendly sentence.",
];

const FIRST_CLAUSE_BOUNDARY_RE = /[.!?。！？](?:\s|$)|[;:\n]/;

interface PromptTiming {
  readonly promptIndex: number;
  readonly prompt: string;
  readonly firstClauseText: string;
  readonly replyText: string;
  readonly replyChars: number;
  readonly approxTokens: number;
  readonly eosToFirstTokenMs: number;
  readonly eosToFirstClauseMs: number;
  readonly ttsFirstClauseSynthMs: number;
  readonly firstAudibleSampleOffsetMs: number;
  readonly eosToFirstAudiblePcmMs: number;
  readonly totalReplyMs: number;
  readonly approxTokensPerSec: number;
  readonly sampleRate: number;
  readonly pcmBytes: number;
  readonly audibleVerified: boolean;
}

interface SummaryStats {
  readonly median: number;
  readonly p90: number;
  readonly mean: number;
  readonly min: number;
  readonly max: number;
}

interface ModelLatencyReport {
  readonly modelId: string;
  readonly modelFile: string;
  readonly startupMs: number;
  readonly measuredCount: number;
  readonly eosToFirstTokenMs: SummaryStats;
  readonly eosToFirstClauseMs: SummaryStats;
  readonly ttsFirstClauseSynthMs: SummaryStats;
  readonly eosToFirstAudiblePcmMs: SummaryStats;
  readonly totalReplyMs: SummaryStats;
  readonly approxTokensPerSec: SummaryStats;
  readonly prompts: readonly PromptTiming[];
}

function round1(value: number): number {
  return Math.floor(value * 10 + 0.5) / 10;
}

function summarize(values: readonly number[]): SummaryStats {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return { median: 0, p90: 0, mean: 0, min: 0, max: 0 };
  const mid = Math.floor(n / 2);
  const median = n % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
  const p90Idx = Math.min(n - 1, Math.max(0, Math.ceil(n * 0.9) - 1));
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    median: round1(median),
    p90: round1(sorted[p90Idx] ?? 0),
    mean: round1(sum / n),
    min: round1(sorted[0] ?? 0),
    max: round1(sorted[n - 1] ?? 0),
  };
}

function findFirstAudibleOffsetMs(samples: Float32Array, sampleRate: number, threshold = 1e-3): number {
  for (let i = 0; i < samples.length; i += 1) {
    if (Math.abs(samples[i] ?? 0) >= threshold) {
      return round1((i / Math.max(1, sampleRate)) * 1000);
    }
  }
  return 0;
}

function extractFirstSpeakableClause(buffer: string, finalized: boolean): string | null {
  const trimmed = buffer.trim();
  if (!trimmed) return null;
  const boundary = FIRST_CLAUSE_BOUNDARY_RE.exec(trimmed);
  if (boundary) {
    const endIdx = boundary.index + boundary[0].length;
    const candidate = trimmed.slice(0, endIdx).trim();
    const parts = splitStreamingClauses(candidate);
    if (parts[0]?.trim()) return parts[0].trim();
    if (candidate.length >= 6) return candidate;
  }
  if (finalized) {
    const parts = splitStreamingClauses(trimmed);
    return parts[0]?.trim() || trimmed;
  }
  // Allow natural comma break once enough words accumulate for streaming TTS dispatch.
  if (trimmed.length >= 36 && trimmed.includes(",")) {
    const commaIdx = trimmed.indexOf(",");
    const part = trimmed.slice(0, commaIdx + 1).trim();
    if (part.length >= 16) return part;
  }
  return null;
}

function parseCliArgs(): { models: BrainChoice[]; outPath: string } {
  const args = process.argv.slice(2);
  let models: BrainChoice[] = [...DEFAULT_MODELS];
  let outPath = resolve("evals/results/raw/p2-2-audible-latency-rtx-pro-4500.json");
  for (let i = 0; i < args.length; i += 1) {
    const flag = args[i];
    const nextArg = args[i + 1];
    if (flag === "--models" && nextArg) {
      models = nextArg
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean) as BrainChoice[];
      i += 1;
    } else if (flag === "--out" && nextArg) {
      outPath = resolve(nextArg);
      i += 1;
    }
  }
  return { models, outPath };
}

function sanitizeText(raw: string): string {
  const home = homedir();
  return home ? raw.split(home).join("~") : raw;
}

async function main(): Promise<void> {
  const { models, outPath } = parseCliArgs();
  const rootModelsDir = process.env["AI_CHAN_MODELS_DIR"]?.trim() || modelsDir();
  const speechCacheDir = join(rootModelsDir, "speech");
  const kokoroWeights = join(speechCacheDir, "onnx-community", "Kokoro-82M-v1.0-ONNX", "onnx", "model_quantized.onnx");
  if (!existsSync(kokoroWeights)) {
    throw new Error(`Kokoro-82M ONNX weights not found at ${sanitizeText(kokoroWeights)}`);
  }

  console.log("Warming Kokoro-82M-v1.0-ONNX (CPU q8) once...");
  const voice = new OnnxVoice({
    cacheDir: speechCacheDir,
    voice: "astra",
    speed: 1.0,
    quantization: "q8",
  });
  const ttsWarmStart = performance.now();
  await voice.warm({ primeInference: true });
  const kokoroWarmMs = round1(performance.now() - ttsWarmStart);
  console.log(`Kokoro-82M warm in ${kokoroWarmMs} ms.`);

  const reports: ModelLatencyReport[] = [];

  try {
    for (const modelId of models) {
      const wanted = resolveBrain(modelId, rootModelsDir, 32 * 1024 * 1024 * 1024);
      if (!wanted.path || !existsSync(wanted.path)) {
        console.log(`Skipping ${modelId}: model file not found on disk.`);
        continue;
      }

      console.log(`\n=== Benchmarking audible latency: ${modelId} (${basename(wanted.path)}) ===`);
      const backend = new ManagedLlamaServerBackend({
        config: {
          enabled: true,
          modelPath: wanted.path,
          modelId,
          modelMeta: wanted.download ?? {
            fileName: basename(wanted.path),
            label: wanted.label,
          },
          contextSize: 8_192,
          gpuLayers: "99",
          flashAttention: true,
          parallelSlots: 1,
          enableJinja: true,
          reasoningBudget: 0,
          speculativeMode: "auto",
          modelsDir: dirname(wanted.path),
          idleUnloadMs: 0,
        },
        extraBinDirs: ["/usr/local/lib/ollama", "/usr/lib/ollama"],
        startupTimeoutMs: 120_000,
        requestTimeoutMs: 90_000,
        idleUnloadMs: 0,
      });

      const bootStart = performance.now();
      try {
        await backend.ensureStarted();
        const startupMs = round1(performance.now() - bootStart);
        console.log(`  Started in ${startupMs} ms.`);

        // Warmup turn (excluded from measurements).
        const warmSession = backend.createSession({
          taskId: `audible-warm-${modelId}`,
          modelId,
          systemPrompt: SYSTEM_PROMPT,
        });
        await warmSession.prompt(WARMUP_PROMPT, {
          maxTokens: 96,
          temperature: 0.3,
        });

        const promptResults: PromptTiming[] = [];

        for (let idx = 0; idx < MEASURED_PROMPTS.length; idx += 1) {
          const promptText = MEASURED_PROMPTS[idx];
          if (!promptText) continue;
          const session = backend.createSession({
            taskId: `audible-${modelId}-${idx + 1}`,
            modelId,
            systemPrompt: SYSTEM_PROMPT,
          });

          let streamed = "";
          let eosToFirstTokenMs: number | null = null;
          let eosToFirstClauseMs: number | null = null;
          let firstClauseText: string | null = null;
          interface TtsResult {
            ttsSynthMs: number;
            firstAudibleOffsetMs: number;
            eosToFirstAudibleMs: number;
            sampleRate: number;
            pcmBytes: number;
            audibleVerified: boolean;
          }
          const ttsState: { promise: Promise<TtsResult> | null } = { promise: null };

          const startTts = (clause: string): void => {
            const ttsStart = performance.now();
            ttsState.promise = (async (): Promise<TtsResult> => {
              let firstChunk: { samples: Float32Array; sampleRate: number } | null = null;
              for await (const chunk of voice.synthesizeStream(clause, "en")) {
                if (!firstChunk) {
                  firstChunk = { samples: chunk.samples, sampleRate: chunk.sampleRate };
                  break;
                }
              }
              if (!firstChunk) {
                throw new Error(`Kokoro emitted zero chunks for clause "${clause.slice(0, 40)}"`);
              }
              const ttsEnd = performance.now();
              const pcm = floatToPcm16le(firstChunk.samples);
              const pcmEnd = performance.now();
              const audibleVerified = hasAudiblePcmSamples(firstChunk.samples);
              if (!audibleVerified || pcm.length === 0) {
                throw new Error(`Kokoro produced silent PCM16 audio for clause "${clause.slice(0, 40)}"`);
              }
              const firstAudibleOffsetMs = findFirstAudibleOffsetMs(
                firstChunk.samples,
                firstChunk.sampleRate,
              );
              return {
                ttsSynthMs: round1(ttsEnd - ttsStart),
                firstAudibleOffsetMs,
                eosToFirstAudibleMs: round1(pcmEnd - t0 + firstAudibleOffsetMs),
                sampleRate: firstChunk.sampleRate,
                pcmBytes: pcm.length,
                audibleVerified,
              };
            })();
          };

          const t0 = performance.now();
          const replyRaw = await session.prompt(promptText, {
            maxTokens: 128,
            temperature: 0.3,
            onTextChunk: (delta: string) => {
              if (!delta) return;
              if (eosToFirstTokenMs === null && delta.trim().length > 0) {
                eosToFirstTokenMs = round1(performance.now() - t0);
              }
              streamed += delta;
              if (firstClauseText === null) {
                const maybeClause = extractFirstSpeakableClause(streamed, false);
                if (maybeClause) {
                  firstClauseText = maybeClause;
                  eosToFirstClauseMs = round1(performance.now() - t0);
                  startTts(maybeClause);
                }
              }
            },
          });
          const totalReplyMs = round1(performance.now() - t0);
          const replyText = (streamed || replyRaw).trim();
          if (eosToFirstTokenMs === null) eosToFirstTokenMs = totalReplyMs;
          if (firstClauseText === null) {
            firstClauseText = extractFirstSpeakableClause(replyText, true) ?? replyText;
            eosToFirstClauseMs = totalReplyMs;
            startTts(firstClauseText);
          }

          const pendingTts = ttsState.promise;
          if (!pendingTts) {
            throw new Error(`Internal error: TTS was not started for prompt ${idx + 1}`);
          }
          const ttsRes = await pendingTts;
          const approxTokens = Math.max(1, Math.round(replyText.length / 4));
          const approxTokensPerSec = round1((approxTokens / Math.max(1, totalReplyMs)) * 1000);

          promptResults.push({
            promptIndex: idx + 1,
            prompt: promptText,
            firstClauseText,
            replyText,
            replyChars: replyText.length,
            approxTokens,
            eosToFirstTokenMs,
            eosToFirstClauseMs: eosToFirstClauseMs ?? totalReplyMs,
            ttsFirstClauseSynthMs: ttsRes.ttsSynthMs,
            firstAudibleSampleOffsetMs: ttsRes.firstAudibleOffsetMs,
            eosToFirstAudiblePcmMs: ttsRes.eosToFirstAudibleMs,
            totalReplyMs,
            approxTokensPerSec,
            sampleRate: ttsRes.sampleRate,
            pcmBytes: ttsRes.pcmBytes,
            audibleVerified: ttsRes.audibleVerified,
          });
          console.log(
            `  [${idx + 1}/${MEASURED_PROMPTS.length}] ttft=${eosToFirstTokenMs}ms clause=${eosToFirstClauseMs}ms tts=${ttsRes.ttsSynthMs}ms audible=${ttsRes.eosToFirstAudibleMs}ms total=${totalReplyMs}ms`,
          );
        }

        const report: ModelLatencyReport = {
          modelId,
          modelFile: basename(wanted.path),
          startupMs,
          measuredCount: promptResults.length,
          eosToFirstTokenMs: summarize(promptResults.map((p) => p.eosToFirstTokenMs)),
          eosToFirstClauseMs: summarize(promptResults.map((p) => p.eosToFirstClauseMs)),
          ttsFirstClauseSynthMs: summarize(promptResults.map((p) => p.ttsFirstClauseSynthMs)),
          eosToFirstAudiblePcmMs: summarize(promptResults.map((p) => p.eosToFirstAudiblePcmMs)),
          totalReplyMs: summarize(promptResults.map((p) => p.totalReplyMs)),
          approxTokensPerSec: summarize(promptResults.map((p) => p.approxTokensPerSec)),
          prompts: promptResults,
        };
        reports.push(report);
        console.log(
          `  SUMMARY ${modelId}: median ttft=${report.eosToFirstTokenMs.median}ms, clause=${report.eosToFirstClauseMs.median}ms, tts=${report.ttsFirstClauseSynthMs.median}ms, audible=${report.eosToFirstAudiblePcmMs.median}ms (p90=${report.eosToFirstAudiblePcmMs.p90}ms)`,
        );
      } finally {
        await backend.stop().catch(() => undefined);
      }
    }
  } finally {
    await voice.dispose().catch(() => undefined);
    await OnnxVoice.disposeSharedEngines().catch(() => undefined);
  }

  if (reports.length === 0) {
    throw new Error("No cached models were benchmarked.");
  }

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ttsEngine: "Kokoro-82M-v1.0-ONNX (q8, CPU)",
    kokoroWarmMs,
    warmupPromptsExcluded: 1,
    measuredPromptsPerModel: MEASURED_PROMPTS.length,
    models: reports,
  };
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${sanitizeText(JSON.stringify(payload, null, 2))}\n`, "utf8");
  console.log(`\nSaved audible latency benchmark report to ${sanitizeText(outPath)}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

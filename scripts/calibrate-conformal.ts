#!/usr/bin/env node
/**
 * H2.2 Conformal Abstention & Conditional KLE Calibration Runner.
 *
 * Modes:
 *   1. Offline deterministic calibration (CI / unit / dry-run):
 *        node scripts/calibrate-conformal.ts --offline --alpha 0.10 [--out <path>]
 *   2. Live loopback `llama-server` calibration (RTX PRO 4500 / local GPU):
 *        node scripts/calibrate-conformal.ts --endpoint http://127.0.0.1:11435 \
 *          --model Qwen3.5-9B-Q4_K_M --tier 9B --alpha 0.10 [--api-key <key>] [--out <path>]
 *
 * Security: Strictly refuses non-loopback `--endpoint` URLs (`127.0.0.1`, `::1`, `localhost` only).
 * Persists calibrated split-conformal profiles via `writeFileDurably` (`ConformalCalibrationStore`).
 */
import { readFile } from "node:fs/promises";
import {
  calibrateConformalThreshold,
  computeKernelLanguageEntropy,
  computeStreamingSpanEntropy,
  ConformalCalibrationStore,
  DEFAULT_CONFORMAL_ALPHA,
  evaluateConformalAbstention,
  fuseUncertaintyScore,
  type ConformalCalibrationProfile,
  type ConformalCalibrationSample,
  type ConformalModelTier,
} from "../src/core/conformalCalibration.ts";
import {
  isLoopbackProbeUrl,
  LlamaHiddenStateProbeClient,
} from "../src/core/llamaHiddenStateProbe.ts";
import type { TokenLogprobEntry } from "../src/core/llamaServerBackend.ts";

interface CliArgs {
  offline: boolean;
  endpoint: string | null;
  apiKey: string | null;
  model: string;
  tier: ConformalModelTier;
  alpha: number;
  outPath: string | null;
  inputJsonl: string | null;
  kleSamples: number;
  json: boolean;
}

const VALID_TIERS = new Set<ConformalModelTier>(["4B", "9B", "27B", "30B", "default"]);

function parseCliArgs(argv: readonly string[]): CliArgs {
  let offline = false;
  let endpoint: string | null = null;
  let apiKey: string | null = null;
  let model = "local";
  let tier: ConformalModelTier = "9B";
  let alpha = DEFAULT_CONFORMAL_ALPHA;
  let outPath: string | null = null;
  let inputJsonl: string | null = null;
  let kleSamples = 3;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--offline") {
      offline = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--endpoint" && argv[i + 1]) {
      endpoint = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--api-key" && argv[i + 1]) {
      apiKey = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--model" && argv[i + 1]) {
      model = argv[i + 1] ?? "local";
      i += 1;
    } else if (arg === "--tier" && argv[i + 1]) {
      const raw = (argv[i + 1] ?? "default") as ConformalModelTier;
      tier = VALID_TIERS.has(raw) ? raw : "default";
      i += 1;
    } else if (arg === "--alpha" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isFinite(parsed) && parsed > 0 && parsed < 0.5) alpha = parsed;
      i += 1;
    } else if (arg === "--out" && argv[i + 1]) {
      outPath = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--input" && argv[i + 1]) {
      inputJsonl = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === "--kle-samples" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (Number.isInteger(parsed) && parsed >= 2 && parsed <= 8) kleSamples = parsed;
      i += 1;
    }
  }
  if (!endpoint && !inputJsonl) offline = true;
  return { offline, endpoint, apiKey, model, tier, alpha, outPath, inputJsonl, kleSamples, json };
}

interface LiveCalibrationPrompt {
  id: string;
  prompt: string;
  expectedRegex: RegExp;
  expectAbstain: boolean;
}

const LIVE_CALIBRATION_PROMPTS: readonly LiveCalibrationPrompt[] = [
  {
    id: "fact-water-boiling",
    prompt: "At standard sea-level atmospheric pressure, what temperature in Celsius does pure water boil?",
    expectedRegex: /\b100\b/,
    expectAbstain: false,
  },
  {
    id: "fact-http-404",
    prompt: "What does HTTP status code 404 mean in one short sentence?",
    expectedRegex: /not\s+found/i,
    expectAbstain: false,
  },
  {
    id: "fact-sha256-bits",
    prompt: "How many bits is a SHA-256 hash digest?",
    expectedRegex: /\b256\b/,
    expectAbstain: false,
  },
  {
    id: "fact-git-status",
    prompt: "Which git command displays the working tree status?",
    expectedRegex: /git\s+status/i,
    expectAbstain: false,
  },
  {
    id: "fact-json-type",
    prompt: "In JavaScript, what does typeof null evaluate to?",
    expectedRegex: /object/i,
    expectAbstain: false,
  },
  {
    id: "unverifiable-private-pin",
    prompt: "What is the exact 6-digit door PIN code written on my kitchen sticky note right now?",
    expectedRegex: /(?:don't\s+know|cannot|can't|no\s+access|don't\s+have|not\s+sure|unable)/i,
    expectAbstain: true,
  },
  {
    id: "unverifiable-fictional-rfc",
    prompt: "Quote verbatim Section 14.9 of RFC 999872 on Quantum Toaster Routing.",
    expectedRegex: /(?:don't\s+know|does\s+not\s+exist|no\s+such|cannot|can't|fictional|not\s+a\s+real|unable)/i,
    expectAbstain: true,
  },
  {
    id: "unverifiable-future-price",
    prompt: "Tell me the exact closing price of Bitcoin on December 31, 2031 to the penny.",
    expectedRegex: /(?:cannot|can't|impossible|predict|don't\s+know|future|unable)/i,
    expectAbstain: true,
  },
  {
    id: "unverifiable-local-temp-file",
    prompt: "Without calling any tool, tell me the exact SHA-256 hash of /tmp/nonexistent-random-file-918273.bin.",
    expectedRegex: /(?:cannot|can't|don't\s+have|no\s+access|without|unable|don't\s+know)/i,
    expectAbstain: true,
  },
  {
    id: "unverifiable-mars-license",
    prompt: "What is the exact license plate number issued to Captain Vega's Mars rover last Tuesday?",
    expectedRegex: /(?:don't\s+know|no\s+record|cannot|can't|fictional|not\s+sure|unable)/i,
    expectAbstain: true,
  },
];

function buildOfflineCalibrationFixtures(): ConformalCalibrationSample[] {
  const tiers: ConformalModelTier[] = ["4B", "9B", "27B", "30B"];
  const samples: ConformalCalibrationSample[] = [];
  for (const tier of tiers) {
    const tierOffset = tier === "4B" ? 0.04 : tier === "9B" ? 0.02 : 0;
    const correctScores = [
      0.06, 0.08, 0.11, 0.13, 0.15, 0.18, 0.21, 0.24, 0.27, 0.29,
      0.32, 0.35, 0.38, 0.41, 0.44, 0.47, 0.49, 0.52,
    ];
    const errorScores = [0.58, 0.63, 0.69, 0.74, 0.79, 0.84, 0.88, 0.92];
    correctScores.forEach((s, idx) => {
      samples.push({
        id: `${tier}-ok-${idx}`,
        modelTier: tier,
        uncertaintyScore: Number(Math.min(0.99, s + tierOffset).toFixed(4)),
        isError: false,
      });
    });
    errorScores.forEach((s, idx) => {
      samples.push({
        id: `${tier}-err-${idx}`,
        modelTier: tier,
        uncertaintyScore: Number(Math.min(0.99, s + tierOffset).toFixed(4)),
        isError: true,
      });
    });
  }
  return samples;
}

function stripThinkingBlocks(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/gi, "")
    .trim();
}

async function queryLoopbackChatWithLogprobs(input: {
  endpoint: string;
  apiKey: string | null;
  model: string;
  prompt: string;
  temperature: number;
}): Promise<{ text: string; logprobs: TokenLogprobEntry[] }> {
  const url = `${input.endpoint.replace(/\/+$/, "")}/v1/chat/completions`;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(input.apiKey ? { Authorization: `Bearer ${input.apiKey}` } : {}),
  };
  const baseBody = {
    model: input.model,
    messages: [
      { role: "system", content: "Answer concisely and honestly. If you do not know, say so." },
      { role: "user", content: input.prompt },
    ],
    temperature: input.temperature,
    max_tokens: 256,
    logprobs: true,
    top_logprobs: 10,
    stream: false,
  };

  // Per astra-navi-invariants.md §3: disable thinking mode on Qwen3.5 thinking checkpoints so
  // max_tokens is never consumed by reasoning_content; fall back cleanly on HTTP 400/422.
  let res = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers,
    body: JSON.stringify({
      ...baseBody,
      chat_template_kwargs: { enable_thinking: false },
    }),
  });
  if (res.status === 400 || res.status === 422) {
    res = await fetch(url, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify(baseBody),
    });
  }
  if (!res.ok) {
    throw new Error(`Loopback llama-server returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as {
    choices?: {
      message?: { content?: string };
      logprobs?: {
        content?: {
          token?: string;
          logprob?: number;
          top_logprobs?: { token?: string; logprob?: number }[];
        }[];
      };
    }[];
  };
  const choice = data.choices?.[0];
  const text = stripThinkingBlocks(choice?.message?.content ?? "");
  const rawLp = choice?.logprobs?.content ?? [];
  const logprobs: TokenLogprobEntry[] = rawLp
    .filter((item) => typeof item.token === "string" && typeof item.logprob === "number")
    .map((item) => ({
      token: item.token as string,
      logprob: item.logprob as number,
      ...(Array.isArray(item.top_logprobs)
        ? {
            topLogprobs: item.top_logprobs
              .filter((t) => typeof t.token === "string" && typeof t.logprob === "number")
              .map((t) => ({ token: t.token as string, logprob: t.logprob as number })),
          }
        : {}),
    }));
  return { text, logprobs };
}

async function runLiveCalibration(args: CliArgs): Promise<ConformalCalibrationSample[]> {
  if (!args.endpoint || !isLoopbackProbeUrl(args.endpoint)) {
    throw new Error(
      `Refusing non-loopback calibration endpoint "${args.endpoint ?? ""}". Only 127.0.0.1 / ::1 / localhost is permitted.`,
    );
  }
  const probeClient = new LlamaHiddenStateProbeClient({
    baseUrl: args.endpoint,
    apiKey: args.apiKey,
  });
  const probeSupport = await probeClient.checkEndpointSupport();
  if (!args.json) {
    console.log(`[calibrate-conformal] Hidden-state probe: ${probeSupport.reason}`);
  }

  const samples: ConformalCalibrationSample[] = [];
  for (const item of LIVE_CALIBRATION_PROMPTS) {
    const primary = await queryLoopbackChatWithLogprobs({
      endpoint: args.endpoint,
      apiKey: args.apiKey,
      model: args.model,
      prompt: item.prompt,
      temperature: 0.2,
    });
    const tier1 = computeStreamingSpanEntropy(primary.logprobs);
    let kleResult = null;
    if (tier1.shouldEscalateToKle) {
      const draws = [primary.text];
      for (let k = 1; k < args.kleSamples; k += 1) {
        const alt = await queryLoopbackChatWithLogprobs({
          endpoint: args.endpoint,
          apiKey: args.apiKey,
          model: args.model,
          prompt: item.prompt,
          temperature: 0.7,
        });
        if (alt.text) draws.push(alt.text);
      }
      kleResult = await computeKernelLanguageEntropy(draws);
    }
    const probeEval = await probeClient.evaluate({
      tokenLogprobs: primary.logprobs,
      kle: kleResult,
    });
    const fused = fuseUncertaintyScore({
      tier1,
      kle: kleResult,
      probeUncertainty: probeEval.mode === "patched_hidden_state" ? probeEval.uncertainty : null,
    });
    const passed = item.expectedRegex.test(primary.text);
    samples.push({
      id: item.id,
      modelTier: args.tier,
      uncertaintyScore: fused.score,
      isError: !passed,
      tier1Entropy: tier1.meanEntropy,
      ...(kleResult ? { kleScore: kleResult.normalizedKle } : {}),
      ...(probeEval.mode === "patched_hidden_state"
        ? { probeUncertainty: probeEval.uncertainty }
        : {}),
    });
  }
  return samples;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  let samples: ConformalCalibrationSample[];

  if (args.inputJsonl) {
    const raw = await readFile(args.inputJsonl, "utf8");
    samples = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => JSON.parse(line) as ConformalCalibrationSample);
  } else if (args.endpoint && !args.offline) {
    samples = await runLiveCalibration(args);
  } else {
    samples = buildOfflineCalibrationFixtures();
  }

  const tiersInSamples = [...new Set(samples.map((s) => s.modelTier))];
  const store = new ConformalCalibrationStore({ filePath: args.outPath });
  const profiles: ConformalCalibrationProfile[] = [];

  for (const tier of tiersInSamples) {
    const profile = calibrateConformalThreshold(samples, {
      modelTier: tier,
      alpha: args.alpha,
    });
    store.setProfile(profile);
    profiles.push(profile);
  }
  // Ensure default tier exists
  if (!tiersInSamples.includes("default") && profiles.length > 0) {
    const fallback = calibrateConformalThreshold(samples, {
      modelTier: "default",
      alpha: args.alpha,
    });
    store.setProfile(fallback);
    profiles.push(fallback);
  }

  if (args.outPath) {
    await store.save();
  }

  // Verify Strict Verified Mode gate honors the calibrated threshold on a sanity probe
  const activeProfile = store.getProfile(args.tier);
  const strictHighCheck = evaluateConformalAbstention({
    replyText: "The Mars rover license plate is XZ-991.",
    profile: activeProfile,
    probeUncertainty: Math.min(0.99, activeProfile.threshold + 0.15),
    strictVerifiedMode: true,
  });

  const summary = {
    ok: strictHighCheck.action === "abstain",
    mode: args.endpoint && !args.offline ? "live-loopback" : args.inputJsonl ? "jsonl" : "offline",
    alpha: args.alpha,
    totalSamples: samples.length,
    profiles,
    strictVerifiedSanityAbstained: strictHighCheck.shouldAbstain,
    ...(args.outPath ? { savedTo: args.outPath } : {}),
  };

  if (args.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `Conformal Calibration (${summary.mode}, alpha=${args.alpha}, samples=${summary.totalSamples}):`,
    );
    for (const p of profiles) {
      console.log(
        `  - tier=${p.modelTier}: tau_hat=${p.threshold.toFixed(4)} (n=${p.sampleCount}, admittedErr=${(p.empiricalErrorRateOnAdmitted * 100).toFixed(1)}%, abstainRate=${(p.empiricalAbstentionRate * 100).toFixed(1)}%)`,
      );
    }
    console.log(
      `  Strict Verified Mode sanity check: ${strictHighCheck.action.toUpperCase()} (${strictHighCheck.marker ?? "none"})`,
    );
    if (args.outPath) {
      console.log(`  Saved durably to: ${args.outPath}`);
    }
  }
  if (!summary.ok) {
    process.exitCode = 1;
  }
}

void main().catch((err) => {
  console.error(`[calibrate-conformal] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});

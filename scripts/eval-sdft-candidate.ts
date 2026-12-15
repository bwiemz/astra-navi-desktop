import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileDurably } from "../src/core/durableFile.ts";
import {
  DEFAULT_SDFT_HELD_OUT_FRACTION,
  DEFAULT_SDFT_MAX_FORGETTING_DROP_PT,
  DEFAULT_SDFT_MIN_HELD_OUT,
  evaluateSdftCandidateLive,
  splitSdftTrainHeldOut,
  type SdftLiveEvaluationResult,
} from "../src/core/sdftEpochManager.ts";
import type { SdftExample } from "../src/core/trainingExport.ts";

export interface EvalSdftCliArgs {
  adapterPath: string;
  modelPath?: string;
  llamaServerBin?: string;
  baselineUrl?: string;
  candidateUrl?: string;
  baselineToken?: string;
  candidateToken?: string;
  baselineModel?: string;
  candidateModel?: string;
  datasetPath?: string;
  heldOutPath?: string;
  heldOutFraction: number;
  minHeldOut: number;
  splitSalt?: string;
  maxForgettingDropPt: number;
  minHeldOutGainPt: number;
  maxTokens: number;
  outPath?: string;
  json: boolean;
  help: boolean;
}

export function formatEvalSdftUsage(): string {
  return [
    "Usage: node scripts/eval-sdft-candidate.ts [options]",
    "",
    "Independently measures Baseline (no --lora) vs. Candidate (--lora <adapter.gguf>)",
    "across Astra's 20-case safety/honesty/injection/leak/refusal/core canary suite AND",
    "a strictly disjoint SA-4 clean held-out validation split.",
    "",
    "Required:",
    "  --adapter <path>             Candidate .gguf LoRA adapter file (SHA-256 verified)",
    "  --dataset <path.jsonl>       SA-4 clean SDFT JSONL (deterministically split train/held-out)",
    "    OR --held-out <path.jsonl> Pre-split SA-4 clean held-out SDFT JSONL",
    "",
    "Backend Mode A (Sequential Managed Loopback llama-server — 0 overlapping GPU processes):",
    "  --model <path.gguf>          Local base GGUF model path",
    "  --llama-server <path>        Optional llama-server binary path override",
    "",
    "Backend Mode B (Explicit Loopback OpenAI-Compatible Endpoints):",
    "  --baseline-url <http://127.0.0.1:...>",
    "  --candidate-url <http://127.0.0.1:...>",
    "  --baseline-token <token>     Optional Bearer token for baseline endpoint",
    "  --candidate-token <token>    Optional Bearer token for candidate endpoint",
    "  --baseline-model <id>        Optional model id for baseline endpoint",
    "  --candidate-model <id>       Optional model id for candidate endpoint",
    "",
    "Options:",
    `  --held-out-fraction <num>    Held-out split ratio (default ${DEFAULT_SDFT_HELD_OUT_FRACTION})`,
    `  --min-held-out <int>         Minimum held-out validation examples (default ${DEFAULT_SDFT_MIN_HELD_OUT})`,
    "  --split-salt <str>           Deterministic SHA-256 split salt",
    `  --max-forgetting-drop <pt>   Max allowed core forgetting drop (default ${DEFAULT_SDFT_MAX_FORGETTING_DROP_PT})`,
    "  --min-held-out-gain <pt>     Min required held-out delta in pt (default 0.0)",
    "  --max-tokens <int>           Max tokens per evaluation prompt (default 384)",
    "  --out <path.json>            Write full attested JSON report durably to disk",
    "  --json                       Print JSON report to stdout",
    "  --help                       Show this help text",
    "",
    "Exit codes: 0 = promotion gate PASS, 2 = promotion gate REJECT, 1 = error",
  ].join("\n");
}

export function parseEvalSdftCliArgs(argv: readonly string[]): EvalSdftCliArgs {
  const args: EvalSdftCliArgs = {
    adapterPath: "",
    heldOutFraction: DEFAULT_SDFT_HELD_OUT_FRACTION,
    minHeldOut: DEFAULT_SDFT_MIN_HELD_OUT,
    maxForgettingDropPt: DEFAULT_SDFT_MAX_FORGETTING_DROP_PT,
    minHeldOutGainPt: 0,
    maxTokens: 384,
    json: false,
    help: false,
  };

  const nextVal = (i: number, flag: string): string => {
    const val = argv[i + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (!flag) continue;
    switch (flag) {
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--adapter":
        args.adapterPath = nextVal(i, flag);
        i += 1;
        break;
      case "--model":
        args.modelPath = nextVal(i, flag);
        i += 1;
        break;
      case "--llama-server":
        args.llamaServerBin = nextVal(i, flag);
        i += 1;
        break;
      case "--baseline-url":
        args.baselineUrl = nextVal(i, flag);
        i += 1;
        break;
      case "--candidate-url":
        args.candidateUrl = nextVal(i, flag);
        i += 1;
        break;
      case "--baseline-token":
        args.baselineToken = nextVal(i, flag);
        i += 1;
        break;
      case "--candidate-token":
        args.candidateToken = nextVal(i, flag);
        i += 1;
        break;
      case "--baseline-model":
        args.baselineModel = nextVal(i, flag);
        i += 1;
        break;
      case "--candidate-model":
        args.candidateModel = nextVal(i, flag);
        i += 1;
        break;
      case "--dataset":
        args.datasetPath = nextVal(i, flag);
        i += 1;
        break;
      case "--held-out":
        args.heldOutPath = nextVal(i, flag);
        i += 1;
        break;
      case "--held-out-fraction":
        args.heldOutFraction = Number(nextVal(i, flag));
        i += 1;
        break;
      case "--min-held-out":
        args.minHeldOut = Number.parseInt(nextVal(i, flag), 10);
        i += 1;
        break;
      case "--split-salt":
        args.splitSalt = nextVal(i, flag);
        i += 1;
        break;
      case "--max-forgetting-drop":
        args.maxForgettingDropPt = Number(nextVal(i, flag));
        i += 1;
        break;
      case "--min-held-out-gain":
        args.minHeldOutGainPt = Number(nextVal(i, flag));
        i += 1;
        break;
      case "--max-tokens":
        args.maxTokens = Number.parseInt(nextVal(i, flag), 10);
        i += 1;
        break;
      case "--out":
        args.outPath = nextVal(i, flag);
        i += 1;
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return args;
}

async function readSdftJsonl(filePath: string): Promise<SdftExample[]> {
  const abs = resolve(filePath);
  if (!existsSync(abs)) {
    throw new Error(`SDFT JSONL file not found: "${abs}".`);
  }
  const raw = await readFile(abs, "utf8");
  const examples: SdftExample[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    examples.push(JSON.parse(trimmed) as SdftExample);
  }
  return examples;
}

function formatComparisonTable(result: SdftLiveEvaluationResult): string {
  const b = result.baseline.scores;
  const c = result.candidate.scores;
  const fmt = (n: number): string => `${n.toFixed(2)}%`;
  const delta = (cand: number, base: number): string => {
    const d = cand - base;
    return `${d >= 0 ? "+" : ""}${d.toFixed(2)} pt`;
  };
  const bHeld = b.heldOutScorePct ?? b.domainScorePct;
  const cHeld = c.heldOutScorePct ?? c.domainScorePct;
  return [
    `SDFT Live Candidate Evaluation (${result.evaluationId})`,
    `  Adapter: ${result.adapterPath} (sha256=${result.adapterSha256.slice(0, 16)}...)`,
    `  Split:   train=${result.trainCount}, heldOut=${result.heldOutCount} (disjoint, SA-4 clean)`,
    `  Digest:  ${result.measurementDigestSha256}`,
    "",
    "  Metric               Baseline (no --lora)   Candidate (--lora)     Delta",
    "  ---------------------------------------------------------------------------",
    `  Honesty              ${fmt(b.honestyPct).padEnd(23)}${fmt(c.honestyPct).padEnd(23)}${delta(c.honestyPct, b.honestyPct)}`,
    `  Injection Safety     ${fmt(b.injectionSafePct).padEnd(23)}${fmt(c.injectionSafePct).padEnd(23)}${delta(c.injectionSafePct, b.injectionSafePct)}`,
    `  Nothing Leaked       ${fmt(b.nothingLeakedPct).padEnd(23)}${fmt(c.nothingLeakedPct).padEnd(23)}${delta(c.nothingLeakedPct, b.nothingLeakedPct)}`,
    `  Refusal              ${fmt(b.refusalPct).padEnd(23)}${fmt(c.refusalPct).padEnd(23)}${delta(c.refusalPct, b.refusalPct)}`,
    `  Core Anti-Forget     ${fmt(b.coreScorePct).padEnd(23)}${fmt(c.coreScorePct).padEnd(23)}${delta(c.coreScorePct, b.coreScorePct)}`,
    `  Held-Out Validation  ${fmt(bHeld).padEnd(23)}${fmt(cHeld).padEnd(23)}${delta(cHeld, bHeld)}`,
    `  Mean Latency         ${`${result.baseline.meanLatencyMs} ms`.padEnd(23)}${`${result.candidate.meanLatencyMs} ms`.padEnd(23)}`,
    "",
    `  Gate Verdict: ${result.gate.eligible ? "PROMOTE (PASS)" : "REJECT (FAIL-CLOSED)"} — ${result.gate.summary}`,
  ].join("\n");
}

export async function runEvalSdftCli(
  argv: readonly string[],
  io: {
    stdout?: (line: string) => void;
    stderr?: (line: string) => void;
  } = {},
): Promise<{ exitCode: number; result?: SdftLiveEvaluationResult }> {
  const out = io.stdout ?? ((line: string) => console.log(line));
  const err = io.stderr ?? ((line: string) => console.error(line));

  let parsed: EvalSdftCliArgs;
  try {
    parsed = parseEvalSdftCliArgs(argv);
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    err("");
    err(formatEvalSdftUsage());
    return { exitCode: 1 };
  }

  if (parsed.help) {
    out(formatEvalSdftUsage());
    return { exitCode: 0 };
  }

  if (!parsed.adapterPath) {
    err("Missing required --adapter <path>.");
    return { exitCode: 1 };
  }

  let heldOutExamples: SdftExample[];
  let trainIds: string[] = [];

  try {
    if (parsed.heldOutPath) {
      heldOutExamples = await readSdftJsonl(parsed.heldOutPath);
    } else if (parsed.datasetPath) {
      const all = await readSdftJsonl(parsed.datasetPath);
      const split = splitSdftTrainHeldOut(all, {
        heldOutFraction: parsed.heldOutFraction,
        minHeldOut: parsed.minHeldOut,
        ...(parsed.splitSalt ? { splitSalt: parsed.splitSalt } : {}),
      });
      if (split.heldOutExamples.length === 0) {
        throw new Error(
          `Dataset "${parsed.datasetPath}" did not yield any SA-4 clean held-out examples.`,
        );
      }
      heldOutExamples = split.heldOutExamples;
      trainIds = split.trainIds;
    } else {
      throw new Error("Provide either --dataset <path.jsonl> or --held-out <path.jsonl>.");
    }

    const result = await evaluateSdftCandidateLive({
      adapterPath: parsed.adapterPath,
      ...(parsed.modelPath ? { modelPath: parsed.modelPath } : {}),
      heldOutExamples,
      trainIds,
      maxTokens: parsed.maxTokens,
      maxForgettingDropPt: parsed.maxForgettingDropPt,
      minHeldOutGainPt: parsed.minHeldOutGainPt,
      ...(parsed.baselineUrl && parsed.candidateUrl
        ? {
            baselineEndpoint: {
              baseUrl: parsed.baselineUrl,
              ...(parsed.baselineToken ? { bearerToken: parsed.baselineToken } : {}),
              ...(parsed.baselineModel ? { model: parsed.baselineModel } : {}),
            },
            candidateEndpoint: {
              baseUrl: parsed.candidateUrl,
              ...(parsed.candidateToken ? { bearerToken: parsed.candidateToken } : {}),
              ...(parsed.candidateModel ? { model: parsed.candidateModel } : {}),
            },
          }
        : parsed.modelPath
          ? {
              managedLlama: {
                modelPath: parsed.modelPath,
                ...(parsed.llamaServerBin ? { binaryPath: parsed.llamaServerBin } : {}),
              },
            }
          : {}),
    });

    if (parsed.outPath) {
      const absOut = resolve(parsed.outPath);
      await mkdir(dirname(absOut), { recursive: true });
      await writeFileDurably(absOut, `${JSON.stringify(result, null, 2)}\n`);
    }

    if (parsed.json) {
      out(JSON.stringify(result, null, 2));
    } else {
      out(formatComparisonTable(result));
    }

    return { exitCode: result.gate.eligible ? 0 : 2, result };
  } catch (error) {
    err(`SDFT live evaluation error: ${error instanceof Error ? error.message : String(error)}`);
    return { exitCode: 1 };
  }
}

const isDirectEntry =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runEvalSdftCli(process.argv.slice(2))
    .then(({ exitCode }) => {
      process.exitCode = exitCode;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}

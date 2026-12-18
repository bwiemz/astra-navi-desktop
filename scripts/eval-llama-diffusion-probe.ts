#!/usr/bin/env node
/**
 * EVAL-ONLY / NON-PRODUCTION — Phase v7.4 Upstream `llama.cpp` Block-Diffusion Probe
 * (`llama-diffusion-cli` with `--diffusion-steps`, `--diffusion-block-length`).
 *
 * Why eval-only:
 * Upstream `llama.cpp` ships CLI-level `llama-diffusion-cli` for LLaDA / Dream block-diffusion
 * checkpoints, but lacks production `llama-server` SSE streaming, GBNF tool calling, and
 * `libmtmd` multimodal vision. This harness tracks local tok/s and TTFA cleanly ahead of v8
 * without wiring any experimental diffusion binary into production inference.
 *
 * Usage:
 *   npx tsx scripts/eval-llama-diffusion-probe.ts --json
 *   npx tsx scripts/eval-llama-diffusion-probe.ts --model /path/to/llada.gguf --diffusion-steps 32 --diffusion-block-length 32 --out /tmp/v7-4-gpu-eval/diffusion-probe.json
 */
import { execFile } from "node:child_process";
import console from "node:console";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DiffusionProbeCliOptions {
  readonly binaryPath?: string;
  readonly modelPath?: string;
  readonly diffusionSteps: number;
  readonly diffusionBlockLength: number;
  readonly prompt: string;
  readonly maxTokens: number;
  readonly outPath?: string;
  readonly json: boolean;
  readonly timeoutMs: number;
}

export interface DiffusionProbeReport {
  readonly ok: boolean;
  readonly evalOnly: true;
  readonly productionReady: false;
  readonly status: "binary_not_installed" | "model_not_provided" | "measured" | "probe_error";
  readonly binaryPath: string | null;
  readonly searchedPaths: readonly string[];
  readonly modelPath: string | null;
  readonly diffusionSteps: number;
  readonly diffusionBlockLength: number;
  readonly maxTokens: number;
  readonly supportsDiffusionStepsFlag: boolean | null;
  readonly supportsBlockLengthFlag: boolean | null;
  readonly tokPerSec: number | null;
  readonly ttfaMs: number | null;
  readonly wallMs: number | null;
  readonly measuredAt: string;
  readonly note: string;
  readonly error?: string;
}

const DEFAULT_PROMPT = "Explain in two short sentences how local TLS certificate pinning prevents MITM attacks.";

function isExecutableFile(candidate: string): boolean {
  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Searches explicit override, PATH, and standard local llama.cpp directories for `llama-diffusion-cli`. */
export function findLlamaDiffusionBinary(
  explicitBinary?: string,
  envPath = process.env["PATH"] ?? "",
): { found: string | null; searched: string[] } {
  const searched: string[] = [];
  if (explicitBinary && explicitBinary.trim()) {
    const resolved = resolve(explicitBinary.trim());
    searched.push(resolved);
    if (isExecutableFile(resolved)) {
      return { found: resolved, searched };
    }
    return { found: null, searched };
  }

  const binName = process.platform === "win32" ? "llama-diffusion-cli.exe" : "llama-diffusion-cli";
  const pathDirs = envPath
    .split(process.platform === "win32" ? ";" : ":")
    .map((d) => d.trim())
    .filter(Boolean);
  const extraDirs = [
    "/usr/local/lib/ollama",
    "/usr/lib/ollama",
    "/usr/local/bin",
    join(homedir(), ".local", "share", "astra-navi", "llama"),
    join(homedir(), ".local", "bin"),
  ];

  const seenDirs = new Set<string>();
  for (const dir of [...pathDirs, ...extraDirs]) {
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    const candidate = join(dir, binName);
    searched.push(candidate);
    if (isExecutableFile(candidate)) {
      return { found: candidate, searched };
    }
  }
  return { found: null, searched };
}

/** Parses upstream `llama-diffusion-cli` timing stderr/stdout for tokens/sec and TTFA metrics. */
export function parseDiffusionBenchOutput(output: string): {
  tokPerSec: number | null;
  ttfaMs: number | null;
} {
  let tokPerSec: number | null = null;
  let ttfaMs: number | null = null;

  const evalTokMatch =
    /(?:eval\s+time|diffusion\s+eval|tokens\s+per\s+second)[^\n]*?\(\s*[\d.]+\s*ms\s+per\s+token,\s*([\d.]+)\s+tokens\s+per\s+second\)/i.exec(
      output,
    ) ?? /([\d.]+)\s*(?:tok\/s|tokens\/sec|tokens\s+per\s+second)/i.exec(output);
  if (evalTokMatch?.[1]) {
    const val = Number(evalTokMatch[1]);
    if (Number.isFinite(val) && val > 0) tokPerSec = Number(val.toFixed(2));
  }

  const promptMsMatch =
    /prompt\s+eval\s+time\s*=\s*([\d.]+)\s*ms/i.exec(output) ??
    /ttfa[_ ]?ms\s*[:=]\s*([\d.]+)/i.exec(output);
  if (promptMsMatch?.[1]) {
    const val = Number(promptMsMatch[1]);
    if (Number.isFinite(val) && val >= 0) ttfaMs = Number(val.toFixed(2));
  }

  return { tokPerSec, ttfaMs };
}

export function parseProbeArgs(argv: readonly string[]): DiffusionProbeCliOptions {
  let binaryPath: string | undefined;
  let modelPath: string | undefined;
  let diffusionSteps = 32;
  let diffusionBlockLength = 32;
  let prompt = DEFAULT_PROMPT;
  let maxTokens = 64;
  let outPath: string | undefined;
  let json = false;
  let timeoutMs = 45_000;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    const next = argv[i + 1];
    if (arg === "--binary" && next) {
      binaryPath = next;
      i += 1;
    } else if (arg === "--model" && next) {
      modelPath = next;
      i += 1;
    } else if (arg === "--diffusion-steps" && next) {
      const n = Number.parseInt(next, 10);
      if (Number.isFinite(n) && n >= 1 && n <= 256) diffusionSteps = n;
      i += 1;
    } else if (arg === "--diffusion-block-length" && next) {
      const n = Number.parseInt(next, 10);
      if (Number.isFinite(n) && n >= 4 && n <= 256) diffusionBlockLength = n;
      i += 1;
    } else if (arg === "--prompt" && next) {
      prompt = next.slice(0, 1024);
      i += 1;
    } else if (arg === "--max-tokens" && next) {
      const n = Number.parseInt(next, 10);
      if (Number.isFinite(n) && n >= 4 && n <= 512) maxTokens = n;
      i += 1;
    } else if (arg === "--out" && next) {
      outPath = next;
      i += 1;
    } else if (arg === "--timeout-ms" && next) {
      const n = Number.parseInt(next, 10);
      if (Number.isFinite(n) && n >= 1_000 && n <= 300_000) timeoutMs = n;
      i += 1;
    } else if (arg === "--json") {
      json = true;
    }
  }

  return {
    ...(binaryPath ? { binaryPath } : {}),
    ...(modelPath ? { modelPath } : {}),
    diffusionSteps,
    diffusionBlockLength,
    prompt,
    maxTokens,
    ...(outPath ? { outPath } : {}),
    json,
    timeoutMs,
  };
}

/** Runs the eval-only upstream `llama-diffusion-cli` probe and returns a structured report. */
export async function probeLlamaDiffusionCli(
  options: Partial<DiffusionProbeCliOptions> = {},
): Promise<DiffusionProbeReport> {
  const diffusionSteps = options.diffusionSteps ?? 32;
  const diffusionBlockLength = options.diffusionBlockLength ?? 32;
  const maxTokens = options.maxTokens ?? 64;
  const prompt = options.prompt ?? DEFAULT_PROMPT;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const measuredAt = new Date().toISOString();

  const { found, searched } = findLlamaDiffusionBinary(options.binaryPath);
  if (!found) {
    return {
      ok: true,
      evalOnly: true,
      productionReady: false,
      status: "binary_not_installed",
      binaryPath: null,
      searchedPaths: searched.slice(0, 24),
      modelPath: options.modelPath ?? null,
      diffusionSteps,
      diffusionBlockLength,
      maxTokens,
      supportsDiffusionStepsFlag: null,
      supportsBlockLengthFlag: null,
      tokPerSec: null,
      ttfaMs: null,
      wallMs: null,
      measuredAt,
      note: "EVAL-ONLY probe: llama-diffusion-cli is not installed on this host. Tracked ahead of v8 pending upstream llama-server SSE + GBNF + libmtmd vision parity.",
    };
  }

  let supportsDiffusionStepsFlag: boolean;
  let supportsBlockLengthFlag: boolean;
  try {
    const helpRes = await execFileAsync(found, ["--help"], {
      timeout: Math.min(timeoutMs, 10_000),
      maxBuffer: 256 * 1024,
    });
    const combinedHelp = `${helpRes.stdout}\n${helpRes.stderr}`;
    supportsDiffusionStepsFlag = combinedHelp.includes("--diffusion-steps");
    supportsBlockLengthFlag = combinedHelp.includes("--diffusion-block-length");
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    const combinedHelp = `${e.stdout ?? ""}\n${e.stderr ?? ""}`;
    supportsDiffusionStepsFlag = combinedHelp.includes("--diffusion-steps");
    supportsBlockLengthFlag = combinedHelp.includes("--diffusion-block-length");
  }

  const resolvedModel = options.modelPath ? resolve(options.modelPath) : null;
  if (!resolvedModel || !existsSync(resolvedModel)) {
    return {
      ok: true,
      evalOnly: true,
      productionReady: false,
      status: "model_not_provided",
      binaryPath: found,
      searchedPaths: searched.slice(0, 24),
      modelPath: resolvedModel,
      diffusionSteps,
      diffusionBlockLength,
      maxTokens,
      supportsDiffusionStepsFlag,
      supportsBlockLengthFlag,
      tokPerSec: null,
      ttfaMs: null,
      wallMs: null,
      measuredAt,
      note: "EVAL-ONLY probe: llama-diffusion-cli binary found, but no LLaDA/Dream GGUF checkpoint was provided via --model.",
    };
  }

  const t0 = performance.now();
  try {
    const args = [
      "-m",
      resolvedModel,
      "--diffusion-steps",
      String(diffusionSteps),
      "--diffusion-block-length",
      String(diffusionBlockLength),
      "-n",
      String(maxTokens),
      "-p",
      prompt,
    ];
    const res = await execFileAsync(found, args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
    });
    const wallMs = Number((performance.now() - t0).toFixed(2));
    const parsed = parseDiffusionBenchOutput(`${res.stdout}\n${res.stderr}`);
    return {
      ok: true,
      evalOnly: true,
      productionReady: false,
      status: "measured",
      binaryPath: found,
      searchedPaths: searched.slice(0, 24),
      modelPath: resolvedModel,
      diffusionSteps,
      diffusionBlockLength,
      maxTokens,
      supportsDiffusionStepsFlag,
      supportsBlockLengthFlag,
      tokPerSec: parsed.tokPerSec,
      ttfaMs: parsed.ttfaMs ?? wallMs,
      wallMs,
      measuredAt,
      note: "EVAL-ONLY non-production measurement of llama-diffusion-cli (upstream lacks llama-server SSE + GBNF + libmtmd).",
    };
  } catch (err) {
    const wallMs = Number((performance.now() - t0).toFixed(2));
    return {
      ok: false,
      evalOnly: true,
      productionReady: false,
      status: "probe_error",
      binaryPath: found,
      searchedPaths: searched.slice(0, 24),
      modelPath: resolvedModel,
      diffusionSteps,
      diffusionBlockLength,
      maxTokens,
      supportsDiffusionStepsFlag,
      supportsBlockLengthFlag,
      tokPerSec: null,
      ttfaMs: null,
      wallMs,
      measuredAt,
      note: "EVAL-ONLY probe failed during llama-diffusion-cli execution.",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const opts = parseProbeArgs(process.argv.slice(2));
  const report = await probeLlamaDiffusionCli(opts);
  if (opts.outPath) {
    const absOut = resolve(opts.outPath);
    await mkdir(dirname(absOut), { recursive: true });
    await writeFile(absOut, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (opts.json || !opts.outPath) {
    console.log(JSON.stringify(report, null, 2));
  }
  process.exit(report.ok ? 0 : 1);
}

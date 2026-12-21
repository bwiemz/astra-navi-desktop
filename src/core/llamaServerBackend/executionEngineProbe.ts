import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { probeKvAndSpeculativeCapabilities } from "../kvCompression.ts";
import { verifyNextGenEngineGgufWeights } from "../fastWeightShadowState.ts";
import { verifyRwkv7GgufWeights } from "../rwkvRecurrentProfile.ts";
import { buildLlamaServerEnv } from "../visionSidecar.ts";
import type { ExecFileHelpFn, LlamaServerCapabilities } from "./types.ts";

const HELP_PROBE_DEFAULT_TIMEOUT_MS = 8_000;
const HELP_PROBE_MAX_BUFFER_BYTES = 1024 * 1024;

/** Help-text flags that would indicate mainline `llama-server` block-diffusion decoding. */
const BLOCK_DIFFUSION_SERVER_FLAGS = [
  "--diffusion-steps",
  "--diffusion-block-length",
  "--diffusion-algorithm",
  "--block-diffusion",
] as const;

const MAMBA3_MIMO_SERVER_FLAGS = ["--mamba-mimo", "--mamba3-mimo", "--ssm-mimo"] as const;
const TITANS_FAST_WEIGHT_SERVER_FLAGS = [
  "--titans-lmm",
  "--ttt-state-path",
  "--fast-weight-shadow",
] as const;
const HUGINN_LOOPED_SERVER_FLAGS = [
  "--huginn-loops",
  "--recurrent-depth",
  "--looped-depth",
] as const;

function hasHelpFlag(helpText: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,])${escaped}(?=$|[\\s,=])`, "m").test(helpText);
}

function defaultExecFileHelp(
  binaryPath: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: true; env: NodeJS.ProcessEnv },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    execFile(binaryPath, [...args], { ...options, encoding: "utf8" }, (err, stdout, stderr) => {
      const out = typeof stdout === "string" ? stdout : "";
      const errText = typeof stderr === "string" ? stderr : "";
      if (!err) {
        resolvePromise({ stdout: out, stderr: errText });
        return;
      }
      const combined = `${out}\n${errText}`;
      if (
        hasHelpFlag(combined, "--ctx-size") ||
        hasHelpFlag(combined, "--host") ||
        hasHelpFlag(combined, "--port")
      ) {
        resolvePromise({ stdout: out, stderr: errText });
        return;
      }
      reject(err);
    });
  });
}

export interface ExecutionEngineHelpFlags {
  readonly supportsBlockDiffusion: boolean;
  readonly supportsFp8Kv: boolean;
  readonly supportsMtp: boolean;
  readonly supportsAotWarmup: boolean;
  readonly supportsGbnf: boolean;
  readonly supportsNgramMod: boolean;
  readonly supportsSpecDraftNMax: boolean;
  readonly supportsSpecDraftNMin?: boolean;
  readonly supportsSpecDraftPMin?: boolean;
  readonly supportsSpecDraftNgl?: boolean;
  readonly supportsSpecDraftSampling?: boolean;
  readonly supportsDflash?: boolean;
  readonly supportsDflash2?: boolean;
  readonly supportsBatchSize?: boolean;
  readonly supportsUbatchSize?: boolean;
  readonly supportsCacheReuse?: boolean;
  readonly supportsSlotSavePath: boolean;
  readonly supportsMamba3Mimo?: boolean;
  readonly supportsTitansFastWeight?: boolean;
  readonly supportsHuginnLooped?: boolean;
  readonly specTypes: readonly string[];
  readonly kvCacheTypes: readonly string[];
  /** Speculative drafters that are themselves block-diffusion models (e.g. `draft-dflash`). */
  readonly blockDiffusionDraftSpecTypes: readonly string[];
}

function parseHelpList(helpText: string, flagRe: RegExp): string[] {
  const m = flagRe.exec(helpText);
  if (!m?.[1]) return [];
  return m[1]
    .split(/[,\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => /^[a-z0-9_.-]{1,32}$/.test(t));
}

/** Parses `llama-server --help` for the v8.2 execution-engine capability flags. */
export function parseExecutionEngineHelpOutput(helpText: string): ExecutionEngineHelpFlags {
  const kvSpec = probeKvAndSpeculativeCapabilities(helpText);
  const specTypes = parseHelpList(helpText, /--spec-type\s+([a-z0-9_,-]{3,400})/i);
  const kvCacheTypes = parseHelpList(
    helpText,
    /--cache-type-k\s+TYPE[\s\S]{0,120}?allowed values:\s*([a-z0-9_, ]{3,200})/i,
  );
  const fp8Names = new Set(["f8_e4m3", "fp8_e4m3", "fp8", "e4m3"]);
  return {
    supportsBlockDiffusion: BLOCK_DIFFUSION_SERVER_FLAGS.some((f) => hasHelpFlag(helpText, f)),
    supportsFp8Kv: kvCacheTypes.some((t) => fp8Names.has(t)),
    supportsMtp: specTypes.includes("draft-mtp"),
    supportsAotWarmup: hasHelpFlag(helpText, "--warmup"),
    supportsGbnf: hasHelpFlag(helpText, "--grammar"),
    supportsNgramMod: specTypes.includes("ngram-mod") || kvSpec.supportsNgramMod === true,
    supportsSpecDraftNMax: kvSpec.supportsSpecDraftNMax === true,
    supportsSpecDraftNMin: kvSpec.supportsSpecDraftNMin === true,
    supportsSpecDraftPMin: kvSpec.supportsSpecDraftPMin === true,
    supportsSpecDraftNgl: kvSpec.supportsSpecDraftNgl === true,
    supportsSpecDraftSampling: kvSpec.supportsSpecDraftSampling === true,
    supportsDflash: specTypes.includes("draft-dflash") || kvSpec.supportsDflash === true,
    supportsDflash2: specTypes.includes("draft-dflash2") || kvSpec.supportsDflash2 === true,
    supportsBatchSize: kvSpec.supportsBatchSize === true,
    supportsUbatchSize: kvSpec.supportsUbatchSize === true,
    supportsCacheReuse: kvSpec.supportsCacheReuse === true,
    supportsSlotSavePath: hasHelpFlag(helpText, "--slot-save-path"),
    supportsMamba3Mimo: MAMBA3_MIMO_SERVER_FLAGS.some((f) => hasHelpFlag(helpText, f)),
    supportsTitansFastWeight: TITANS_FAST_WEIGHT_SERVER_FLAGS.some((f) => hasHelpFlag(helpText, f)),
    supportsHuginnLooped: HUGINN_LOOPED_SERVER_FLAGS.some((f) => hasHelpFlag(helpText, f)),
    specTypes,
    kvCacheTypes,
    blockDiffusionDraftSpecTypes: specTypes.filter((t) => /dflash|diffusion/.test(t)),
  };
}

export interface ExecutionEngineCapabilities extends ExecutionEngineHelpFlags {
  readonly probed: boolean;
  readonly binaryPath: string | null;
  readonly versionLine: string | null;
  /** Sibling `llama-diffusion-cli` (example CLI, NOT server decoding) present on disk. */
  readonly diffusionCliPresent: boolean;
  readonly supportsRwkv7: boolean;
  readonly rwkv7Reason: string;
  readonly rwkv7StateBytes: number | null;
  readonly blockDiffusionReason: string;
  readonly mamba3Reason?: string;
  readonly titansReason?: string;
  readonly huginnReason?: string;
  readonly probedAtMs: number;
}

export function unprobedExecutionEngineCapabilities(reason: string): ExecutionEngineCapabilities {
  return {
    probed: false,
    binaryPath: null,
    versionLine: null,
    supportsBlockDiffusion: false,
    supportsFp8Kv: false,
    supportsMtp: false,
    supportsAotWarmup: false,
    supportsGbnf: false,
    supportsNgramMod: false,
    supportsSpecDraftNMax: false,
    supportsSpecDraftNMin: false,
    supportsSpecDraftPMin: false,
    supportsSpecDraftNgl: false,
    supportsSpecDraftSampling: false,
    supportsDflash: false,
    supportsDflash2: false,
    supportsBatchSize: false,
    supportsUbatchSize: false,
    supportsCacheReuse: false,
    supportsSlotSavePath: false,
    supportsMamba3Mimo: false,
    supportsTitansFastWeight: false,
    supportsHuginnLooped: false,
    specTypes: [],
    kvCacheTypes: [],
    blockDiffusionDraftSpecTypes: [],
    diffusionCliPresent: false,
    supportsRwkv7: false,
    rwkv7Reason: reason,
    rwkv7StateBytes: null,
    blockDiffusionReason: reason,
    mamba3Reason: reason,
    titansReason: reason,
    huginnReason: reason,
    probedAtMs: 0,
  };
}

/**
 * Converts probed `LlamaServerCapabilities` (captured during `ManagedLlamaServerBackend` startup)
 * into `ExecutionEngineCapabilities` with zero extra subprocess spawns.
 */
export function executionEngineCapabilitiesFromLlamaCaps(
  caps: LlamaServerCapabilities | null | undefined,
  options?: { readonly rwkvVerified?: boolean; readonly rwkvReason?: string; readonly rwkvStateBytes?: number | null },
): ExecutionEngineCapabilities {
  if (!caps || !caps.probed) {
    return unprobedExecutionEngineCapabilities("llama-server capabilities not probed yet.");
  }
  const kvCacheTypes =
    caps.kvCacheTypes && caps.kvCacheTypes.length > 0
      ? caps.kvCacheTypes
      : caps.supportsCacheTypeK
        ? ["f16", "q8_0", "q4_0"]
        : ["f16"];
  const specTypes =
    caps.specTypes && caps.specTypes.length > 0
      ? caps.specTypes
      : [
          ...(caps.supportsMtp ? ["draft-mtp"] : []),
          ...(caps.supportsNgramMod ? ["ngram-mod"] : []),
          ...(caps.supportsEagle3 ? ["draft-eagle3"] : []),
          ...(caps.supportsDraftSimple ? ["draft-simple"] : []),
        ];
  const supportsBlockDiffusion = caps.supportsBlockDiffusion === true;
  const supportsRwkv7 = caps.supportsRwkv7 === true || options?.rwkvVerified === true;
  return {
    probed: true,
    binaryPath: caps.binaryPath || null,
    versionLine: null,
    supportsBlockDiffusion,
    supportsFp8Kv: caps.supportsFp8Kv === true,
    supportsMtp: caps.supportsMtp === true || specTypes.includes("draft-mtp"),
    supportsAotWarmup: caps.supportsAotWarmup === true,
    supportsGbnf: caps.supportsGbnf === true,
    supportsNgramMod: caps.supportsNgramMod === true || specTypes.includes("ngram-mod"),
    supportsSpecDraftNMax: caps.supportsSpecDraftNMax === true,
    supportsSpecDraftNMin: caps.supportsSpecDraftNMin === true,
    supportsSpecDraftPMin: caps.supportsSpecDraftPMin === true,
    supportsSpecDraftNgl: caps.supportsSpecDraftNgl === true,
    supportsSpecDraftSampling: caps.supportsSpecDraftSampling === true,
    supportsDflash: caps.supportsDflash === true || specTypes.includes("draft-dflash"),
    supportsDflash2: caps.supportsDflash2 === true || specTypes.includes("draft-dflash2"),
    supportsBatchSize: caps.supportsBatchSize === true,
    supportsUbatchSize: caps.supportsUbatchSize === true,
    supportsCacheReuse: caps.supportsCacheReuse === true,
    supportsSlotSavePath: caps.supportsSlotSavePath === true,
    supportsMamba3Mimo: caps.supportsMamba3Mimo === true,
    supportsTitansFastWeight: caps.supportsTitansFastWeight === true,
    supportsHuginnLooped: caps.supportsHuginnLooped === true,
    specTypes,
    kvCacheTypes,
    blockDiffusionDraftSpecTypes: specTypes.filter((t) => /dflash|diffusion/.test(t)),
    diffusionCliPresent: false,
    supportsRwkv7,
    rwkv7Reason:
      options?.rwkvReason ??
      (supportsRwkv7
        ? "Verified RWKV-7 GGUF weights available."
        : "No verified RWKV-7 GGUF configured on this server."),
    rwkv7StateBytes: options?.rwkvStateBytes ?? null,
    blockDiffusionReason: supportsBlockDiffusion
      ? "llama-server advertises block-diffusion decoding flags."
      : "NO_MAINLINE_SERVER_SUPPORT: installed llama-server advertises no block-diffusion decoding flags.",
    mamba3Reason:
      caps.supportsMamba3Mimo === true
        ? "llama-server advertises Mamba-3 MIMO kernel flags."
        : "NO_MAINLINE_SERVER_SUPPORT: installed llama-server lacks Mamba-3 MIMO ggml kernels.",
    titansReason:
      caps.supportsTitansFastWeight === true
        ? "llama-server advertises Titans/TTT-E2E fast-weight state flags."
        : "NO_MAINLINE_SERVER_SUPPORT: installed llama-server lacks Titans/TTT-E2E fast-weight kernels.",
    huginnReason:
      caps.supportsHuginnLooped === true
        ? "llama-server advertises Huginn adaptive looped-depth flags."
        : "NO_MAINLINE_SERVER_SUPPORT: installed llama-server lacks Huginn adaptive looped-depth kernels.",
    probedAtMs: caps.mtimeMs,
  };
}

/**
 * Probes the installed `llama-server` (`--help` + `--version`, `execFile`, zero shell, bounded
 * timeout) and an optional opt-in RWKV-7 GGUF header.
 */
export async function probeExecutionEngineCapabilities(
  binaryPath: string | null,
  options?: {
    readonly execFileImpl?: ExecFileHelpFn;
    readonly timeoutMs?: number;
    readonly rwkvModelPath?: string | null;
    readonly mamba3ModelPath?: string | null;
    readonly titansModelPath?: string | null;
    readonly huginnModelPath?: string | null;
    readonly nowMs?: () => number;
  },
): Promise<ExecutionEngineCapabilities> {
  const now = options?.nowMs ?? Date.now;
  if (!binaryPath) return unprobedExecutionEngineCapabilities("No llama-server binary found.");
  const timeout = Math.max(250, Math.min(10_000, Math.trunc(options?.timeoutMs ?? HELP_PROBE_DEFAULT_TIMEOUT_MS)));
  const runner = options?.execFileImpl ?? defaultExecFileHelp;
  const execOpts = {
    timeout,
    maxBuffer: HELP_PROBE_MAX_BUFFER_BYTES,
    windowsHide: true as const,
    env: buildLlamaServerEnv(binaryPath, "0"),
  };
  let helpText: string;
  try {
    const { stdout, stderr } = await runner(binaryPath, ["--help"], execOpts);
    helpText = `${stdout}\n${stderr}`;
  } catch {
    return { ...unprobedExecutionEngineCapabilities("llama-server --help probe failed."), binaryPath };
  }
  if (!hasHelpFlag(helpText, "--ctx-size") && !hasHelpFlag(helpText, "--port")) {
    return { ...unprobedExecutionEngineCapabilities("Binary did not print llama-server help."), binaryPath };
  }
  let versionLine: string | null;
  try {
    const { stdout, stderr } = await runner(binaryPath, ["--version"], execOpts);
    versionLine = `${stdout}\n${stderr}`.split(/\r?\n/).find((l) => /version/i.test(l))?.trim().slice(0, 160) ?? null;
  } catch {
    versionLine = null;
  }
  const flags = parseExecutionEngineHelpOutput(helpText);
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const diffusionCliPresent = existsSync(join(dirname(binaryPath), `llama-diffusion-cli${exeSuffix}`));
  const rwkv = await verifyRwkv7GgufWeights(options?.rwkvModelPath ?? null);
  const mamba3Gguf = options?.mamba3ModelPath
    ? await verifyNextGenEngineGgufWeights("mamba3-mimo-optin", options.mamba3ModelPath)
    : null;
  const titansGguf = options?.titansModelPath
    ? await verifyNextGenEngineGgufWeights("titans-shadow-optin", options.titansModelPath)
    : null;
  const huginnGguf = options?.huginnModelPath
    ? await verifyNextGenEngineGgufWeights("huginn-looped-optin", options.huginnModelPath)
    : null;
  const supportsMamba3Mimo =
    flags.supportsMamba3Mimo && (mamba3Gguf ? mamba3Gguf.verified : true);
  const supportsTitansFastWeight =
    flags.supportsTitansFastWeight && (titansGguf ? titansGguf.verified : true);
  const supportsHuginnLooped =
    flags.supportsHuginnLooped && (huginnGguf ? huginnGguf.verified : true);
  return {
    ...flags,
    supportsMamba3Mimo,
    supportsTitansFastWeight,
    supportsHuginnLooped,
    probed: true,
    binaryPath,
    versionLine,
    diffusionCliPresent,
    supportsRwkv7: rwkv.verified,
    rwkv7Reason: rwkv.reason,
    rwkv7StateBytes: rwkv.stateBytes,
    blockDiffusionReason: flags.supportsBlockDiffusion
      ? "llama-server advertises block-diffusion decoding flags."
      : `NO_MAINLINE_SERVER_SUPPORT: Installed llama-server advertises no block-diffusion decoding flags${
          diffusionCliPresent ? " (llama-diffusion-cli is an example CLI, not server decoding)" : ""
        }${flags.blockDiffusionDraftSpecTypes.length > 0 ? `; ${flags.blockDiffusionDraftSpecTypes.join("/")} is a speculative drafter, not Fast-dLLM v2 decoding` : ""}.`,
    mamba3Reason: !flags.supportsMamba3Mimo
      ? "NO_MAINLINE_SERVER_SUPPORT: Installed llama-server lacks Mamba-3 MIMO ggml kernel flags."
      : mamba3Gguf && !mamba3Gguf.verified
        ? mamba3Gguf.reason
        : "llama-server advertises Mamba-3 MIMO kernel flags.",
    titansReason: !flags.supportsTitansFastWeight
      ? "NO_MAINLINE_SERVER_SUPPORT: Installed llama-server lacks Titans/TTT-E2E fast-weight kernel flags."
      : titansGguf && !titansGguf.verified
        ? titansGguf.reason
        : "llama-server advertises Titans/TTT-E2E fast-weight state flags (IFC shadow-state isolated).",
    huginnReason: !flags.supportsHuginnLooped
      ? "NO_MAINLINE_SERVER_SUPPORT: Installed llama-server lacks Huginn adaptive looped-depth kernel flags."
      : huginnGguf && !huginnGguf.verified
        ? huginnGguf.reason
        : "llama-server advertises Huginn adaptive looped-depth flags.",
    probedAtMs: now(),
  };
}

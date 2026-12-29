import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { probeKvAndSpeculativeCapabilities } from "../kvCompression.ts";
import { buildLlamaServerEnv } from "../visionSidecar.ts";
import { parseExecutionEngineHelpOutput } from "./executionEngineProbe.ts";
import type { ExecFileHelpFn, LlamaServerCapabilities } from "./types.ts";

const HELP_PROBE_DEFAULT_TIMEOUT_MS = 8_000;
const HELP_PROBE_MAX_BUFFER_BYTES = 1024 * 1024;
const HELP_PROBE_CACHE_MAX_ENTRIES = 32;

/** How long a program that did not answer is left alone before it is asked again. */
const HELP_PROBE_RETRY_AFTER_MS = 60_000;

/** What each program answered, for good; and of one that did not answer, until when it is let be. */
const capabilityCache = new Map<
  string,
  { readonly caps: LlamaServerCapabilities; readonly until: number }
>();

function hasHelpFlag(helpText: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,])${escaped}(?=$|[\\s,=])`, "m").test(helpText);
}

/** Parses `llama-server --help` output into verified CLI capability flags. */
export function parseLlamaServerHelpOutput(
  helpText: string,
  binaryPath = "",
  mtimeMs = 0,
): LlamaServerCapabilities {
  const moeCacheSizeFlag = hasHelpFlag(helpText, "--moe-cache-mib")
    ? "--moe-cache-mib"
    : hasHelpFlag(helpText, "--moe-cache-mb")
      ? "--moe-cache-mb"
      : hasHelpFlag(helpText, "--moe-cache-size")
        ? "--moe-cache-size"
        : null;
  const kvSpecCaps = probeKvAndSpeculativeCapabilities(helpText);
  const eeFlags = parseExecutionEngineHelpOutput(helpText);
  const supportsCacheTypeK = kvSpecCaps.supportsCacheTypeK;
  const supportsCacheTypeV = kvSpecCaps.supportsCacheTypeV;
  const supportsFlashAttn = kvSpecCaps.supportsFlashAttn;
  return {
    probed: true,
    binaryPath,
    mtimeMs,
    supportsCacheRam: hasHelpFlag(helpText, "--cache-ram"),
    moeCacheSizeFlag,
    supportsMoeCacheCpuShare: hasHelpFlag(helpText, "--moe-cache-cpu-share"),
    supportsNCpuMoe: hasHelpFlag(helpText, "--n-cpu-moe"),
    supportsCpuMoe: hasHelpFlag(helpText, "--cpu-moe"),
    supportsSpecType: kvSpecCaps.supportsSpecType,
    supportsMmproj: hasHelpFlag(helpText, "--mmproj"),
    supportsNoMmprojOffload: hasHelpFlag(helpText, "--no-mmproj-offload"),
    supportsKvUnified: hasHelpFlag(helpText, "--kv-unified"),
    supportsKvUnifiedPerSlot: hasHelpFlag(helpText, "--kv-unified-per-slot"),
    supportsNoCacheIdleSlots: hasHelpFlag(helpText, "--no-cache-idle-slots"),
    supportsJinja: hasHelpFlag(helpText, "--jinja"),
    supportsReasoningBudget: hasHelpFlag(helpText, "--reasoning-budget"),
    supportsReasoningBudgetMessage: hasHelpFlag(helpText, "--reasoning-budget-message"),
    supportsParallelSlots: hasHelpFlag(helpText, "-np") || hasHelpFlag(helpText, "--parallel"),
    supportsSlotSavePath: hasHelpFlag(helpText, "--slot-save-path"),
    supportsCtxCheckpoints:
      hasHelpFlag(helpText, "--ctx-checkpoints") ||
      hasHelpFlag(helpText, "--ctx-checkpoints-max") ||
      hasHelpFlag(helpText, "--ctx-checkpoint-max"),
    supportsAudioInput:
      hasHelpFlag(helpText, "--audio-min-tokens") ||
      hasHelpFlag(helpText, "--mtmd-audio") ||
      hasHelpFlag(helpText, "--mmproj-audio") ||
      /\blibmtmd\b/i.test(helpText) ||
      /\binput_audio\b/i.test(helpText),
    supportsAudioSpeech:
      hasHelpFlag(helpText, "--audio-speech") ||
      hasHelpFlag(helpText, "--tts-model") ||
      hasHelpFlag(helpText, "--vocoder-model") ||
      /\/v1\/audio\/speech\b/i.test(helpText),
    supportsAudioTranscriptions:
      hasHelpFlag(helpText, "--audio-transcriptions") ||
      /\/v1\/audio\/transcriptions\b/i.test(helpText),
    supportsCacheTypeK,
    supportsCacheTypeV,
    supportsFlashAttn,
    supportsAsymmetricKv: kvSpecCaps.supportsAsymmetricKv,
    supportsTurboQuant3: kvSpecCaps.supportsTurboQuant3,
    supportsExpectedAttention: kvSpecCaps.supportsExpectedAttention,
    supportsEagle3: kvSpecCaps.supportsEagle3,
    supportsDraftSimple: kvSpecCaps.supportsDraftSimple,
    supportsDflash: kvSpecCaps.supportsDflash || eeFlags.supportsDflash === true,
    supportsDflash2: kvSpecCaps.supportsDflash2 || eeFlags.supportsDflash2 === true,
    supportsNgramMod: kvSpecCaps.supportsNgramMod || eeFlags.supportsNgramMod,
    supportsNgramMapK4v: kvSpecCaps.supportsNgramMapK4v,
    supportsSpecDraftModel: kvSpecCaps.supportsSpecDraftModel,
    supportsCheckpointMinStep: kvSpecCaps.supportsCheckpointMinStep,
    supportsDraftCacheTypes:
      hasHelpFlag(helpText, "--cache-type-k-draft") && hasHelpFlag(helpText, "--cache-type-v-draft"),
    supportsSpecDraftNMax: kvSpecCaps.supportsSpecDraftNMax,
    supportsSpecDraftNMin: kvSpecCaps.supportsSpecDraftNMin === true,
    supportsSpecDraftPMin: kvSpecCaps.supportsSpecDraftPMin === true,
    supportsSpecDraftNUbatch: kvSpecCaps.supportsSpecDraftNUbatch === true,
    supportsSpecDraftNgl: kvSpecCaps.supportsSpecDraftNgl === true,
    supportsSpecDraftSampling: kvSpecCaps.supportsSpecDraftSampling === true,
    supportsBatchSize: kvSpecCaps.supportsBatchSize === true,
    supportsUbatchSize: kvSpecCaps.supportsUbatchSize === true,
    supportsCacheReuse: kvSpecCaps.supportsCacheReuse === true,
    supportsHiddenStateProbe: kvSpecCaps.supportsHiddenStateProbe,
    supportsLora: hasHelpFlag(helpText, "--lora"),
    supportsControlVector: hasHelpFlag(helpText, "--control-vector"),
    supportsControlVectorScaled: hasHelpFlag(helpText, "--control-vector-scaled"),
    supportsControlVectorLayerRange: hasHelpFlag(helpText, "--control-vector-layer-range"),
    supportsRpc: hasHelpFlag(helpText, "--rpc"),
    supportsAotWarmup: eeFlags.supportsAotWarmup,
    supportsGbnf: eeFlags.supportsGbnf,
    supportsFp8Kv: eeFlags.supportsFp8Kv,
    supportsMtp: eeFlags.supportsMtp,
    supportsBlockDiffusion: eeFlags.supportsBlockDiffusion,
    supportsRwkv7: false,
    supportsMamba3Mimo: eeFlags.supportsMamba3Mimo,
    supportsTitansFastWeight: eeFlags.supportsTitansFastWeight,
    supportsHuginnLooped: eeFlags.supportsHuginnLooped,
    specTypes: eeFlags.specTypes,
    kvCacheTypes: eeFlags.kvCacheTypes,
  };
}

function unprobedFallbackCapabilities(binaryPath: string, mtimeMs: number): LlamaServerCapabilities {
  return {
    probed: false,
    binaryPath,
    mtimeMs,
    // Keep explicit --cache-ram active on fallback so 16 GB PCs never hit llama-server's 8192 MiB default,
    // while strictly omitting unverified MoE cache / jinja / kv-unified / reasoning-budget / slot / audio / asymmetric-kv / rpc flags.
    supportsCacheRam: true,
    moeCacheSizeFlag: null,
    supportsMoeCacheCpuShare: false,
    supportsNCpuMoe: true,
    supportsCpuMoe: true,
    supportsSpecType: true,
    supportsMmproj: true,
    supportsNoMmprojOffload: true,
    supportsKvUnified: false,
    supportsNoCacheIdleSlots: false,
    supportsJinja: false,
    supportsReasoningBudget: false,
    supportsReasoningBudgetMessage: false,
    supportsParallelSlots: true,
    supportsSlotSavePath: false,
    supportsCtxCheckpoints: false,
    supportsAudioInput: false,
    supportsAudioSpeech: false,
    supportsAudioTranscriptions: false,
    supportsCacheTypeK: false,
    supportsCacheTypeV: false,
    supportsFlashAttn: false,
    supportsAsymmetricKv: false,
    supportsLora: true,
    supportsControlVector: false,
    supportsControlVectorScaled: false,
    supportsControlVectorLayerRange: false,
    supportsRpc: false,
  };
}

export function clearLlamaServerCapabilityCache(): void {
  capabilityCache.clear();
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
      // Some llama-server builds print full --help text while exiting non-zero.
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

/**
 * Probes `llama-server --help` once per `(binaryPath, mtimeMs)` with zero shell interpolation
 * (`execFile`) and a bounded timeout so only verified flags are emitted on launch. A program that
 * did not answer (a busy computer, a virus scan) is asked again after a minute.
 */
export async function probeLlamaServerCapabilities(
  binaryPath: string,
  options?: {
    timeoutMs?: number;
    execFileImpl?: ExecFileHelpFn;
    forceRefresh?: boolean;
  },
): Promise<LlamaServerCapabilities> {
  let mtimeMs: number;
  try {
    mtimeMs = Math.trunc(statSync(binaryPath).mtimeMs);
  } catch {
    mtimeMs = 0;
  }
  const cacheKey = `${binaryPath}\0${mtimeMs}`;
  if (!options?.forceRefresh && !options?.execFileImpl) {
    const cached = capabilityCache.get(cacheKey);
    if (cached && performance.now() < cached.until) return cached.caps;
  }

  const timeout = Math.max(
    250,
    Math.min(10_000, Math.trunc(options?.timeoutMs ?? HELP_PROBE_DEFAULT_TIMEOUT_MS)),
  );
  const runner = options?.execFileImpl ?? defaultExecFileHelp;
  let caps: LlamaServerCapabilities;
  try {
    const { stdout, stderr } = await runner(binaryPath, ["--help"], {
      timeout,
      maxBuffer: HELP_PROBE_MAX_BUFFER_BYTES,
      windowsHide: true,
      env: buildLlamaServerEnv(binaryPath, "0"),
    });
    const combined = `${stdout}\n${stderr}`;
    const looksLikeLlamaHelp =
      hasHelpFlag(combined, "--ctx-size") ||
      hasHelpFlag(combined, "--host") ||
      hasHelpFlag(combined, "--port") ||
      hasHelpFlag(combined, "--cache-ram") ||
      hasHelpFlag(combined, "--n-cpu-moe") ||
      hasHelpFlag(combined, "--moe-cache-mib");
    caps = looksLikeLlamaHelp
      ? parseLlamaServerHelpOutput(combined, binaryPath, mtimeMs)
      : unprobedFallbackCapabilities(binaryPath, mtimeMs);
  } catch {
    caps = unprobedFallbackCapabilities(binaryPath, mtimeMs);
  }

  if (!options?.execFileImpl && mtimeMs > 0) {
    if (capabilityCache.size >= HELP_PROBE_CACHE_MAX_ENTRIES) {
      const oldestKey = capabilityCache.keys().next().value;
      if (oldestKey !== undefined) capabilityCache.delete(oldestKey);
    }
    const until = caps.probed ? Infinity : performance.now() + HELP_PROBE_RETRY_AFTER_MS;
    capabilityCache.set(cacheKey, { caps, until });
  }
  return caps;
}

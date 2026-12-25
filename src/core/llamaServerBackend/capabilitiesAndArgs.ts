import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer } from "node:net";
import { basename, resolve } from "node:path";
import {
  DEFAULT_EXECUTION_ENGINE_PROFILE,
  isExecutionEngineProfileId,
  resolveExecutionEngine,
  type ExecutionEngineFallbackCode,
  type ExecutionEngineProfileId,
} from "../executionEngineProfile.ts";
import {
  resolveEffectiveQuantProfile,
  type EffectiveQuantProfileResolution,
} from "../gpuQuantSupport.ts";
import {
  isSafeDraftModelGgufPath,
  negotiateKvCachePlan,
  probeKvAndSpeculativeCapabilities,
  resolveSpeculativeDecodingArgs,
} from "../kvCompression.ts";
import {
  buildSafeLlamaRpcArgs,
  parseStrictLoopbackRpcEndpoint,
} from "../llamaRpcTunnel.ts";
import {
  negotiateLumineKvPrecision,
} from "../lumineSecondThought.ts";
import {
  buildLlamaCpp10Args,
  findCatalogEntry,
  isMoeCpuOffloadAllowedForHostRam,
  isThinkingCapableModel,
  resolveMtpLaunchConfig,
  type LlamaCliKvPrecision,
  type LlamaCliSupportedFlags,
} from "../models.ts";
import { buildLlamaServerEnv } from "../visionSidecar.ts";
import type { VisionServerFlags } from "../visionSidecar/types.ts";
import {
  executionEngineCapabilitiesFromLlamaCaps,
  parseExecutionEngineHelpOutput,
  probeExecutionEngineCapabilities,
  unprobedExecutionEngineCapabilities,
  type ExecutionEngineCapabilities,
  type ExecutionEngineHelpFlags,
} from "./executionEngineProbe.ts";
import {
  checkOmniInferenceModelLicense,
  isOmniAudioCapableModel,
} from "./omniAudio.ts";
import {
  estimateManagedLlamaResourceFootprint,
  resolveDefaultCacheRamMb,
  resolveDefaultCtxCheckpoints,
} from "./resourceFootprint.ts";
import {
  buildStaticBasePrefixSlotFileName,
  canUseStaticBasePrefixCache,
  isDeltaNetRecurrentModel,
  validateStaticBasePrefixPrompt,
} from "./staticPrefixCache.ts";
import {
  hasSafeNonSymlinkDraftPath,
  PERF_ENGINE_DEFAULTS,
  resolveAutoLosslessSpeculativePlan,
  resolvePrefillBatchAndCacheReuseArgs,
  shouldPreferF16KvForModel,
} from "./speculativeAndBatch.ts";
import {
  DEFAULT_PARALLEL_SLOTS,
  DEFAULT_REASONING_BUDGET,
  DEFAULT_REASONING_BUDGET_MESSAGE,
  LOOPBACK_LLAMA_HOST,
  type ExecFileHelpFn,
  type LlamaServerCapabilities,
  type ManagedLlamaServerArgsInput,
} from "./types.ts";

const HELP_PROBE_DEFAULT_TIMEOUT_MS = 8_000;
const HELP_PROBE_MAX_BUFFER_BYTES = 1024 * 1024;
const HELP_PROBE_CACHE_MAX_ENTRIES = 32;

const capabilityCache = new Map<string, LlamaServerCapabilities>();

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
 * (`execFile`) and a bounded timeout so only verified flags are emitted on launch.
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
    if (cached) return cached;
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
    capabilityCache.set(cacheKey, caps);
  }
  return caps;
}

/**
 * What the picture reader's server may be told about its memory. Null when the binary did not
 * answer `--help`: the fallback capabilities are guesses, and a server refuses to start over a
 * flag it does not know.
 */
export async function probeVisionServerFlags(
  binaryPath: string,
  options?: Parameters<typeof probeLlamaServerCapabilities>[1],
): Promise<VisionServerFlags | null> {
  const caps = await probeLlamaServerCapabilities(binaryPath, options);
  if (caps.probed !== true) return null;
  return {
    parallel: caps.supportsParallelSlots === true,
    cacheRam: caps.supportsCacheRam === true,
    ctxCheckpoints: caps.supportsCtxCheckpoints === true,
  };
}

export function normalizeGpuLayers(
  gpuLayers: number | "0" | "99" | undefined,
  gpuBusy: boolean,
): string {
  if (gpuBusy) return "0";
  if (gpuLayers === undefined) return "99";
  if (gpuLayers === "0" || gpuLayers === "99") return gpuLayers;
  if (Number.isFinite(gpuLayers) && gpuLayers >= 0) {
    return String(Math.min(999, Math.floor(gpuLayers)));
  }
  return "99";
}

export function normalizeCpuMoeLayers(
  raw: number | null | undefined,
  gpuLayers: string,
): number | null {
  if (gpuLayers === "0") return null;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) return null;
  return Math.min(256, Math.floor(raw));
}

function stripCliFlagPair(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag) {
      i += 1;
      continue;
    }
    const item = args[i];
    if (item !== undefined) out.push(item);
  }
  return out;
}

/**
 * Walks every path component of `absPath` to verify that neither the target nor any existing
 * ancestor directory is a symlink (tolerating macOS OS-root `/var`, `/tmp`, `/etc` aliases).
 * When `requireTargetExists` is true (pre-spawn), the final file must exist and be a regular file.
 */
export function hasSafeNonSymlinkControlVectorPath(
  absPath: string,
  requireTargetExists: boolean,
): boolean {
  return hasSafeNonSymlinkDraftPath(absPath, requireTargetExists);
}

/**
 * Strictly validates a `--control-vector` GGUF path with the same security bar as `draftModelPath`
 * plus full-ancestor symlink rejection: rejects empty strings, leading `-` (flag injection),
 * control chars (`< 0x20` / `0x7f`), `..` traversal, relative paths, non-`.gguf` extensions,
 * symlinks, and any symlinked ancestor directory.
 */
export function isSafeControlVectorGgufPath(rawPath: string | null | undefined): rawPath is string {
  if (!isSafeDraftModelGgufPath(rawPath)) return false;
  const trimmed = rawPath.trim();
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return false;
  return hasSafeNonSymlinkControlVectorPath(trimmed, false);
}

/** Validates an inclusive 1-based `--control-vector-layer-range` tuple `[start, end]`. */
export function validateControlVectorLayerRange(
  range: readonly [number, number] | null | undefined,
): [number, number] | null {
  if (range === undefined || range === null) return null;
  if (!Array.isArray(range) || range.length !== 2) {
    throw new Error(
      "Refused llama-server --control-vector-layer-range: expected [startLayer, endLayer].",
    );
  }
  const [start, end] = range;
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 1 ||
    end > 512 ||
    start > end
  ) {
    throw new Error(
      `Refused llama-server --control-vector-layer-range: invalid bounds [${String(start)}, ${String(end)}] (must be integers 1 <= start <= end <= 512).`,
    );
  }
  return [start, end];
}

/**
 * Builds deterministic loopback-only `llama-server` arguments combining `buildLlamaCpp10Args`
 * (MTP, MoE `--n-cpu-moe` / `-ot`, Vulkan-safe & asymmetric `64k–128k` KV quantization,
 * host-RAM-scaled `--cache-ram`, and probed MoE cache flags) with `--host 127.0.0.1`, `--port`,
 * `--api-key`, `-ngl`, optional unified `--mmproj` vision projector, strictly opt-in zero-PII
 * static base-prefix `--slot-save-path`, and strictly tunneled `--rpc` (`>= b12658`, loopback-only).
 */
/**
 * Slots (`-np`) of a launch. Two when nothing is saved: slot 0 keeps her chat and slot 1 answers
 * the short questions beside it. With one slot each of those throws the chat's cache away.
 */
export function resolveParallelSlots(configured: number | null | undefined): number {
  return typeof configured === "number" && configured >= 1
    ? Math.min(8, Math.floor(configured))
    : DEFAULT_PARALLEL_SLOTS;
}

export function buildManagedLlamaServerArgs(input: ManagedLlamaServerArgsInput): {
  args: string[];
  gpuLayers: string;
  mtpEnabled: boolean;
  cpuMoeLayers: number | null;
  moeOffloadBlockedByHostRam: boolean;
  unifiedVision: boolean;
  supportsAudioInput: boolean;
  cacheRamMb: number;
  kvKeyPrecision: LlamaCliKvPrecision;
  kvValuePrecision: LlamaCliKvPrecision;
  asymmetricKvActive: boolean;
  rpcEndpoints: string[];
  parallelSlots: number;
  kvUnified: boolean;
  jinjaEnabled: boolean;
  reasoningBudget: number | null;
  modelSupportsThinking: boolean;
  staticBasePrefixCacheActive: boolean;
  staticBasePrefixFileName: string | null;
  turboQuantActive: boolean;
  expectedAttentionActive: boolean;
  eagle3Enabled: boolean;
  activeSpecType: string;
  activeDraftModelPath: string | null;
  /** `--spec-draft-n-ubatch` passed to the server; null when the draft inherits the main `-ub`. */
  draftUbatchSize: number | null;
  batchSize: number | null;
  ubatchSize: number | null;
  cacheReuseTokens: number | null;
  ctxCheckpoints: number | null;
  hiddenStateProbeEnabled: boolean;
  activeLoraPath: string | null;
  activeControlVectorPath: string | null;
  effectiveQuantProfile: EffectiveQuantProfileResolution;
  requestedExecutionEngineProfile: ExecutionEngineProfileId;
  activeExecutionEngineProfile: ExecutionEngineProfileId;
  executionEngineFallbackOccurred: boolean;
  executionEngineFallbackCode: ExecutionEngineFallbackCode;
  executionEngineFallbackReason: string | null;
  executionEngineLaunchArgOverrides: string[];
} {
  const cfg = input.config;
  const licenseCheck = checkOmniInferenceModelLicense(
    `${cfg.modelId ?? ""} ${cfg.modelPath}`,
    cfg.modelMeta,
  );
  if (!licenseCheck.allowed) {
    throw new Error(licenseCheck.reason);
  }

  const gpuLayers = normalizeGpuLayers(cfg.gpuLayers, input.gpuBusy === true);
  const flashAttention = cfg.flashAttention !== false;
  const effectiveContextSize = cfg.contextSize ?? 16_384;
  const catalogMeta =
    (cfg.modelId ? findCatalogEntry(cfg.modelId)?.model : null) ??
    findCatalogEntry(basename(cfg.modelPath))?.model ??
    null;
  const resolvedModelMeta = {
    ...(catalogMeta ?? {}),
    ...(cfg.modelMeta ?? {}),
    fileName: cfg.modelMeta?.fileName ?? catalogMeta?.fileName ?? cfg.modelPath,
    label: cfg.modelMeta?.label ?? catalogMeta?.label ?? cfg.modelId ?? "",
  };
  const isAutoSpecMode =
    cfg.speculativeMode === "auto" && cfg.enableMtp !== true;
  const wantsMtp =
    cfg.speculativeMode === "none" || isAutoSpecMode
      ? false
      : cfg.enableMtp === true ||
        cfg.speculativeMode === "mtp" ||
        cfg.speculativeMode === "draft-mtp,ngram-mod";
  const mtpResolved = resolveMtpLaunchConfig(resolvedModelMeta, {
    enabled: wantsMtp,
    draftTokens: cfg.mtpDraftTokens,
    flashAttentionSafe: flashAttention,
    preferQuantizedMainKv: (cfg.kvCachePrecision ?? "q8_0") !== "f16",
  });
  const rawCpuMoeLayers = normalizeCpuMoeLayers(cfg.cpuMoeLayers, gpuLayers);
  const hasExplicitMoeRequest =
    rawCpuMoeLayers !== null || Boolean(cfg.moeTensorOverride?.trim());
  const hostRamMoeCheck =
    input.hostRamBytes !== undefined && hasExplicitMoeRequest
      ? isMoeCpuOffloadAllowedForHostRam(resolvedModelMeta, input.hostRamBytes)
      : null;
  const moeOffloadBlockedByHostRam = hostRamMoeCheck !== null && !hostRamMoeCheck.allowed;
  const cpuMoeLayers = moeOffloadBlockedByHostRam ? null : rawCpuMoeLayers;
  const effectiveMoeTensorOverride = moeOffloadBlockedByHostRam
    ? null
    : (cfg.moeTensorOverride ?? null);

  const requestedCacheRamMb =
    typeof cfg.cacheRamMb === "number" && Number.isFinite(cfg.cacheRamMb) && cfg.cacheRamMb >= 0
      ? Math.round(cfg.cacheRamMb)
      : resolveDefaultCacheRamMb(input.hostRamBytes);
  const caps = input.capabilities ?? null;
  const requestedExecutionEngineProfile: ExecutionEngineProfileId = isExecutionEngineProfileId(
    cfg.executionEngineProfile,
  )
    ? cfg.executionEngineProfile
    : DEFAULT_EXECUTION_ENGINE_PROFILE;
  const eeCapsForResolution = caps
    ? executionEngineCapabilitiesFromLlamaCaps(caps)
    : {
        ...unprobedExecutionEngineCapabilities("Default baseline capabilities (unprobed)."),
        probed: true,
        supportsGbnf: true,
        supportsAotWarmup: true,
        supportsNgramMod: true,
        supportsSpecDraftNMax: true,
        kvCacheTypes: ["f16", "q8_0", "q4_0"],
        specTypes: ["ngram-mod"],
      };
  const eeResolution = resolveExecutionEngine({
    requested: requestedExecutionEngineProfile,
    capabilities: eeCapsForResolution,
  });
  const activeExecutionEngineProfile = eeResolution.active;
  const executionEngineLaunchArgOverrides: string[] = [];
  const emitCacheRam = caps ? caps.supportsCacheRam : true;
  const supportedFlags: LlamaCliSupportedFlags = {
    cacheRam: emitCacheRam,
    moeCacheSizeFlag: caps?.moeCacheSizeFlag ?? null,
    moeCacheCpuShare: caps?.supportsMoeCacheCpuShare ?? false,
  };

  // Asymmetric KV (`-ctk q8_0 -ctv q4_0 -fa on`) for `64k–128k` missions or explicit opt-in,
  // gated on probed `-ctk`/`-ctv`/`-fa` capability flags when capabilities are supplied.
  const wantsAsymmetricKv =
    cfg.asymmetricKv !== false &&
    flashAttention &&
    (cfg.asymmetricKv === true || effectiveContextSize >= 65_536);
  const binarySupportsAsymmetricKv =
    caps === null
      ? true
      : (caps.supportsAsymmetricKv ??
        (caps.supportsCacheTypeK === true &&
          caps.supportsCacheTypeV === true &&
          caps.supportsFlashAttn === true));
  const asymmetricKvActive = wantsAsymmetricKv && binarySupportsAsymmetricKv;
  const fallbackUnsupportedAsymmetric = wantsAsymmetricKv && !binarySupportsAsymmetricKv;

  const preferF16Kv =
    !asymmetricKvActive &&
    cfg.kvCacheKeyPrecision === undefined &&
    cfg.kvCacheValuePrecision === undefined &&
    cfg.preferTurboQuant !== true &&
    shouldPreferF16KvForModel({
      modelMeta: resolvedModelMeta,
      modelId: cfg.modelId,
      totalVramBytes: input.totalVramBytes ?? cfg.totalVramBytes ?? null,
      contextSize: effectiveContextSize,
      gpuLayers,
    });

  let kvKeyPrecision: LlamaCliKvPrecision = asymmetricKvActive
    ? (cfg.kvCacheKeyPrecision ?? "q8_0")
    : preferF16Kv
      ? "f16"
      : (cfg.kvCacheKeyPrecision ?? cfg.kvCachePrecision ?? mtpResolved.mainKvKeyPrecision);
  const requestedKvVal: LlamaCliKvPrecision = asymmetricKvActive
    ? (cfg.kvCacheValuePrecision ?? "q4_0")
    : preferF16Kv
      ? "f16"
      : (cfg.kvCacheValuePrecision ?? cfg.kvCachePrecision ?? mtpResolved.mainKvValuePrecision);
  let kvValuePrecision: LlamaCliKvPrecision = flashAttention ? requestedKvVal : "f16";

  if (fallbackUnsupportedAsymmetric && caps) {
    if (caps.supportsCacheTypeK !== true || caps.supportsCacheTypeV !== true) {
      kvKeyPrecision = "f16";
      kvValuePrecision = "f16";
    } else if (caps.supportsFlashAttn !== true) {
      kvValuePrecision = "f16";
    }
  }

  const useMtpNgramChain =
    mtpResolved.enabled &&
    cfg.speculativeMode === "draft-mtp,ngram-mod" &&
    (caps === null || caps.supportsNgramMod !== false);
  const nonMtpExplicitSpecMode =
    !mtpResolved.enabled &&
    !isAutoSpecMode &&
    cfg.speculativeMode !== undefined &&
    cfg.speculativeMode !== "none" &&
    cfg.speculativeMode !== "mtp" &&
    cfg.speculativeMode !== "draft-mtp,ngram-mod"
      ? cfg.speculativeMode
      : null;

  const rawDraftForArgs =
    input.draftVerificationCompleted === true
      ? (input.verifiedDraftModelPath ?? null)
      : (input.verifiedDraftModelPath ?? cfg.draftModelPath);
  const safeDraftModelPath = isSafeDraftModelGgufPath(rawDraftForArgs)
    ? rawDraftForArgs.trim()
    : null;

  let baseArgs = buildLlamaCpp10Args({
    modelPath: cfg.modelPath,
    contextSize: effectiveContextSize,
    draftModelPath:
      mtpResolved.enabled ||
      isAutoSpecMode ||
      cfg.speculativeMode === "none" ||
      nonMtpExplicitSpecMode !== null
        ? null
        : safeDraftModelPath,
    ...(mtpResolved.enabled
      ? {
          mtpDraftTokens: mtpResolved.mtpDraftTokens,
          mtpDraftKvPrecision: mtpResolved.mtpDraftKvPrecision,
          mtpSpecTypeChain: useMtpNgramChain ? "draft-mtp,ngram-mod" : "draft-mtp",
        }
      : {}),
    kvCachePrecision: kvKeyPrecision,
    kvCacheKeyPrecision: kvKeyPrecision,
    kvCacheValuePrecision: kvValuePrecision,
    ...(cpuMoeLayers !== null ? { moeCpuOffloadLayers: cpuMoeLayers } : {}),
    ...(effectiveMoeTensorOverride ? { moeTensorOverride: effectiveMoeTensorOverride } : {}),
    ...(cfg.moeCacheSizeMb ? { moeCacheSizeMb: cfg.moeCacheSizeMb } : {}),
    ...(cfg.moeCacheCpuShare ? { moeCacheCpuShare: cfg.moeCacheCpuShare } : {}),
    ...(emitCacheRam ? { cacheRamMb: requestedCacheRamMb } : {}),
    ...(input.hostRamBytes !== undefined ? { hostRamBytes: input.hostRamBytes } : {}),
    modelMeta: resolvedModelMeta,
    supportedFlags,
    flashAttention:
      fallbackUnsupportedAsymmetric && caps?.supportsFlashAttn !== true ? false : flashAttention,
  });

  if (fallbackUnsupportedAsymmetric && caps) {
    if (caps.supportsFlashAttn !== true) {
      baseArgs = stripCliFlagPair(baseArgs, "-fa");
    }
    if (caps.supportsCacheTypeK !== true) {
      baseArgs = stripCliFlagPair(baseArgs, "-ctk");
    }
    if (caps.supportsCacheTypeV !== true) {
      baseArgs = stripCliFlagPair(baseArgs, "-ctv");
    }
  }

  if (preferF16Kv && caps?.supportsCacheTypeK === true && caps?.supportsCacheTypeV === true) {
    baseArgs = stripCliFlagPair(stripCliFlagPair(baseArgs, "-ctk"), "-ctv");
    baseArgs.push("-ctk", "f16", "-ctv", "f16");
  }

  // H2.2 TurboQuant (`tq3_0`) / Expected Attention capability-gated KV negotiation
  const negotiatedKv = negotiateKvCachePlan({
    contextSize: effectiveContextSize,
    flashAttention,
    capabilities: caps,
    preferTurboQuant: cfg.preferTurboQuant,
    preferExpectedAttention: cfg.preferExpectedAttention,
    asymmetricKv: cfg.asymmetricKv,
    requestedKeyType: kvKeyPrecision,
    requestedValueType: kvValuePrecision,
  });
  if (negotiatedKv.turboQuantActive) {
    baseArgs = stripCliFlagPair(stripCliFlagPair(baseArgs, "-ctk"), "-ctv");
    baseArgs.push("-ctk", "tq3_0", "-ctv", "tq3_0");
  }
  if (negotiatedKv.expectedAttentionActive) {
    baseArgs.push("--kv-compress", "expected-attention");
  }

  // `lumine2-streaming` thinks ahead in a second slot, so it never runs with fewer than two.
  const requestedParallelSlots =
    activeExecutionEngineProfile === "lumine2-streaming"
      ? Math.max(2, resolveParallelSlots(cfg.parallelSlots))
      : resolveParallelSlots(cfg.parallelSlots);

  // Track 2 automatic lossless speculative decoding (`speculativeMode: "auto"`):
  // Priority: DFlash/DFlash-2 -> native `draft-mtp` -> verified same-family `-md` -> zero-VRAM `ngram-mod`.
  const autoSpecPlan = isAutoSpecMode
    ? resolveAutoLosslessSpeculativePlan({
        config: cfg,
        modelMeta: resolvedModelMeta,
        capabilities: caps,
        gpuLayers,
        contextSize: effectiveContextSize,
        kvKeyPrecision,
        kvValuePrecision,
        parallelSlots: requestedParallelSlots,
        kvUnified: caps?.supportsKvUnified === true,
        cpuMoeLayers,
        moeTensorOverride: effectiveMoeTensorOverride,
        cacheRamMb: emitCacheRam ? requestedCacheRamMb : 0,
        totalVramBytes: input.totalVramBytes ?? cfg.totalVramBytes ?? null,
        freeVramBytes: input.freeVramBytes ?? cfg.freeVramBytes ?? null,
        modelsDir: input.modelsDir ?? cfg.modelsDir ?? null,
        verifiedDraftModelPath:
          input.draftVerificationCompleted === true
            ? (input.verifiedDraftModelPath ?? null)
            : input.verifiedDraftModelPath !== undefined
              ? input.verifiedDraftModelPath
              : safeDraftModelPath,
        draftVerificationCompleted: input.draftVerificationCompleted === true,
        verifiedDraftSpecType: input.verifiedDraftSpecType ?? null,
        verifiedDraftRecommendedMax: input.verifiedDraftRecommendedMax ?? null,
        verifiedDraftRecommendedPMin: input.verifiedDraftRecommendedPMin ?? null,
      })
    : null;

  // Phase v7.0 unified `--spec-type` speculative decoding chains (`ngram-mod`, `ngram-map-k4v`,
  // `draft-simple`, `draft-dflash`, `draft-dflash2`, `draft-eagle3`, `external_draft`).
  const resolvedSpec =
    nonMtpExplicitSpecMode !== null
      ? resolveSpeculativeDecodingArgs({
          mode: nonMtpExplicitSpecMode,
          draftTokens: cfg.mtpDraftTokens ?? PERF_ENGINE_DEFAULTS.mtpDraftTokens,
          draftTokensMin: cfg.specDraftNMin ?? null,
          draftPMin: cfg.specDraftPMin ?? null,
          draftGpuLayers: cfg.draftGpuLayers ?? null,
          draftModelPath: safeDraftModelPath,
          parallelSlots: requestedParallelSlots,
          capabilities: caps,
        })
      : null;

  let effectiveMtpEnabled = mtpResolved.enabled;
  let activeDraftModelPath: string | null = null;
  let draftUbatchSize: number | null = null;
  if (autoSpecPlan && autoSpecPlan.activeSpecType !== "none" && autoSpecPlan.cliArgs.length > 0) {
    baseArgs = stripCliFlagPair(stripCliFlagPair(baseArgs, "-md"), "--spec-draft-model");
    baseArgs.push(...autoSpecPlan.cliArgs);
    effectiveMtpEnabled = autoSpecPlan.mtpEnabled;
    activeDraftModelPath = autoSpecPlan.draftModelPath;
    draftUbatchSize = autoSpecPlan.draftUbatchSize ?? null;
  } else if (resolvedSpec && resolvedSpec.activeMode !== "none" && resolvedSpec.cliArgs.length > 0) {
    baseArgs = stripCliFlagPair(stripCliFlagPair(baseArgs, "-md"), "--spec-draft-model");
    baseArgs.push(...resolvedSpec.cliArgs);
    draftUbatchSize = resolvedSpec.draftUbatchSize ?? null;
    activeDraftModelPath =
      resolvedSpec.activeMode === "ngram-mod" || resolvedSpec.activeMode === "ngram-map-k4v"
        ? null
        : safeDraftModelPath;
  } else if (!mtpResolved.enabled && !isAutoSpecMode && cfg.speculativeMode !== "none" && safeDraftModelPath) {
    activeDraftModelPath = safeDraftModelPath;
  }

  const mtpAllowsDualSlot =
    caps?.supportsSpecDraftSampling === true && caps?.supportsKvUnified === true;
  if (mtpResolved.enabled) {
    if (caps?.supportsSpecDraftSampling === true) {
      baseArgs.push("--spec-draft-sampling", PERF_ENGINE_DEFAULTS.specDraftSampling);
    }
    if (mtpAllowsDualSlot) {
      baseArgs = stripCliFlagPair(baseArgs, "-np");
    }
  }

  const activeSpecTypeBase = effectiveMtpEnabled
    ? autoSpecPlan?.activeSpecType ?? (useMtpNgramChain ? "draft-mtp,ngram-mod" : "draft-mtp")
    : (autoSpecPlan?.activeSpecType ??
      resolvedSpec?.specTypeString ??
      (cfg.speculativeMode !== "none" && safeDraftModelPath !== null ? "external_draft" : "none"));
  let activeSpecType = activeSpecTypeBase;

  if (activeExecutionEngineProfile === "lumine2-streaming") {
    const lumineKv = negotiateLumineKvPrecision({
      supportsFp8Kv: eeCapsForResolution.supportsFp8Kv,
      kvCacheTypes: eeCapsForResolution.kvCacheTypes,
      supportsMtp: eeCapsForResolution.supportsMtp,
      supportsNgramMod: eeCapsForResolution.supportsNgramMod,
      supportsSpecDraftNMax: eeCapsForResolution.supportsSpecDraftNMax,
    });
    if (flashAttention && !negotiatedKv.turboQuantActive && (caps === null || caps.supportsCacheTypeK !== false)) {
      const targetKv = lumineKv.kvType as LlamaCliKvPrecision;
      if (kvKeyPrecision !== targetKv || kvValuePrecision !== targetKv || !baseArgs.includes("-ctk")) {
        baseArgs = stripCliFlagPair(stripCliFlagPair(baseArgs, "-ctk"), "-ctv");
        baseArgs.push("-ctk", targetKv, "-ctv", targetKv);
        kvKeyPrecision = targetKv;
        kvValuePrecision = targetKv;
      }
      executionEngineLaunchArgOverrides.push("-ctk", targetKv, "-ctv", targetKv);
    }
    if (activeSpecType === "none" && cfg.speculativeMode !== "none") {
      if (resolvedModelMeta.supportsMtp === true && eeCapsForResolution.supportsMtp) {
        const specChain = eeCapsForResolution.supportsNgramMod ? "draft-mtp,ngram-mod" : "draft-mtp";
        baseArgs.push("--spec-type", specChain);
        executionEngineLaunchArgOverrides.push("--spec-type", specChain);
        if (eeCapsForResolution.supportsSpecDraftNMax) {
          baseArgs.push("--spec-draft-n-max", "4");
          executionEngineLaunchArgOverrides.push("--spec-draft-n-max", "4");
        }
        activeSpecType = specChain;
      } else if (eeCapsForResolution.supportsNgramMod) {
        baseArgs.push("--spec-type", "ngram-mod");
        executionEngineLaunchArgOverrides.push("--spec-type", "ngram-mod");
        if (eeCapsForResolution.supportsSpecDraftNMax) {
          baseArgs.push("--spec-draft-n-max", "4");
          executionEngineLaunchArgOverrides.push("--spec-draft-n-max", "4");
        }
        activeSpecType = "ngram-mod";
      }
    }
  } else if (activeExecutionEngineProfile === "mamba3-mimo-optin") {
    baseArgs.push("--mamba-mimo");
    executionEngineLaunchArgOverrides.push("--mamba-mimo");
  } else if (activeExecutionEngineProfile === "titans-shadow-optin") {
    baseArgs.push("--titans-lmm");
    executionEngineLaunchArgOverrides.push("--titans-lmm");
  } else if (activeExecutionEngineProfile === "huginn-looped-optin") {
    baseArgs.push("--huginn-loops", "8");
    executionEngineLaunchArgOverrides.push("--huginn-loops", "8");
  }

  // Dual-slot isolation (`-np 2` + `--kv-unified` when probed supported and MTP does not force `-np 1`):
  // Slot 0 holds the persistent conversation KV/DeltaNet prefix; Slot 1 handles stateless vision & decide().
  const mtpForcesSingleSlot = effectiveMtpEnabled && !mtpAllowsDualSlot;
  const effectiveParallelSlots = mtpForcesSingleSlot ? 1 : requestedParallelSlots;
  const kvUnified =
    !mtpForcesSingleSlot && effectiveParallelSlots >= 2 && caps?.supportsKvUnified === true;
  const mmprojPath = cfg.mmprojPath?.trim() || null;
  const brainVramBytes = estimateManagedLlamaResourceFootprint({
    modelPath: cfg.modelPath,
    mmprojPath,
    ...(cfg.modelId !== undefined ? { modelId: cfg.modelId } : {}),
    gpuLayers,
    contextSize: effectiveContextSize,
    kvKeyPrecision,
    kvValuePrecision,
    parallelSlots: effectiveParallelSlots,
    kvUnified,
    mtpEnabled: effectiveMtpEnabled,
    draftModelPath: activeDraftModelPath,
    draftGpuLayers: cfg.draftGpuLayers ?? 99,
    draftUbatchSize,
    cpuMoeLayers,
    moeTensorOverride: effectiveMoeTensorOverride,
    cacheRamMb: 0,
  }).vramBytes;

  const prefillTuning = resolvePrefillBatchAndCacheReuseArgs({
    capabilities: caps,
    gpuLayers,
    totalVramBytes: input.totalVramBytes ?? cfg.totalVramBytes ?? null,
    freeVramBytes: input.freeVramBytes ?? cfg.freeVramBytes ?? null,
    brainVramBytes,
    readsPictures: mmprojPath !== null,
    cacheRamMb: emitCacheRam ? requestedCacheRamMb : 0,
    modelMeta: resolvedModelMeta,
    modelId: cfg.modelId,
    batchSizeOverride: cfg.batchSize,
    ubatchSizeOverride: cfg.ubatchSize,
    cacheReuseOverride: cfg.cacheReuseTokens,
  });

  const args: string[] = [
    ...baseArgs,
    ...prefillTuning.args,
    "--host",
    LOOPBACK_LLAMA_HOST,
    "--port",
    String(input.port),
    "--api-key",
    input.apiKey,
    "-ngl",
    gpuLayers,
  ];

  // H2.2 Loopback-only hidden-state / Lookback Lens probe flag (opt-in + probed supported)
  const hiddenStateProbeEnabled =
    cfg.enableHiddenStateProbe === true && caps?.supportsHiddenStateProbe === true;
  if (hiddenStateProbeEnabled) {
    args.push("--enable-hidden-state-probe");
  }

  // H2.2 Verified active SDFT LoRA GGUF adapter (`--lora <path>`), capability-gated & flag-injection-safe.
  const rawLoraPath = cfg.loraPath?.trim() || null;
  let activeLoraPath: string | null = null;
  if (rawLoraPath) {
    if (rawLoraPath.includes("\0") || rawLoraPath.startsWith("-")) {
      throw new Error("Refused llama-server --lora: invalid adapter path.");
    }
    const loraSupported = caps === null ? true : caps.supportsLora !== false;
    if (loraSupported) {
      const scale =
        typeof cfg.loraScale === "number" && Number.isFinite(cfg.loraScale) && cfg.loraScale > 0
          ? cfg.loraScale
          : null;
      if (scale !== null && Math.abs(scale - 1) > 1e-6) {
        args.push("--lora-scaled", rawLoraPath, String(scale));
      } else {
        args.push("--lora", rawLoraPath);
      }
      activeLoraPath = rawLoraPath;
    }
  }

  // Phase v7.3 strictly path-validated `--control-vector` / `--control-vector-scaled` /
  // `--control-vector-layer-range` seam (disabled by default; rejects `..`, `-`, control chars,
  // relative paths, non-`.gguf`, and symlinks fail-closed).
  const rawControlVectorPath = cfg.controlVectorPath?.trim() || null;
  let activeControlVectorPath: string | null = null;
  if (rawControlVectorPath) {
    if (!isSafeControlVectorGgufPath(rawControlVectorPath)) {
      throw new Error(
        "Refused llama-server --control-vector: path must be an absolute non-symlink .gguf file without '..', leading '-', or control characters.",
      );
    }
    const layerRange = validateControlVectorLayerRange(cfg.controlVectorLayerRange);
    const rawScale = cfg.controlVectorScale;
    let validatedScale: number | null = null;
    if (rawScale !== undefined && rawScale !== null) {
      if (typeof rawScale !== "number" || !Number.isFinite(rawScale) || rawScale < -4 || rawScale > 4) {
        throw new Error(
          `Refused llama-server --control-vector-scaled: invalid scale ${String(rawScale)} (must be finite in [-4, 4]).`,
        );
      }
      validatedScale = rawScale;
    }
    const controlVectorSupported = caps === null ? true : caps.supportsControlVector === true;
    if (controlVectorSupported) {
      const scaledSupported = caps === null ? true : caps.supportsControlVectorScaled === true;
      if (validatedScale !== null && Math.abs(validatedScale - 1) > 1e-6 && scaledSupported) {
        args.push("--control-vector-scaled", rawControlVectorPath, String(validatedScale));
      } else {
        args.push("--control-vector", rawControlVectorPath);
      }
      const rangeSupported = caps === null ? true : caps.supportsControlVectorLayerRange === true;
      if (layerRange && rangeSupported) {
        args.push("--control-vector-layer-range", String(layerRange[0]), String(layerRange[1]));
      }
      activeControlVectorPath = rawControlVectorPath;
    }
  }

  const unifiedVision = mmprojPath !== null;
  if (mmprojPath) {
    args.push("--mmproj", mmprojPath);
    if (gpuLayers === "0") {
      args.push("--no-mmproj-offload");
    }
  }

  // `lumine2-streaming` emits explicit `--parallel <N>` + `--warmup`.
  if (!mtpForcesSingleSlot) {
    if (activeExecutionEngineProfile === "lumine2-streaming") {
      args.push("--parallel", String(effectiveParallelSlots));
      executionEngineLaunchArgOverrides.push("--parallel", String(effectiveParallelSlots));
    } else {
      args.push("-np", String(effectiveParallelSlots));
    }
  }
  if (activeExecutionEngineProfile === "lumine2-streaming" && eeCapsForResolution.supportsAotWarmup) {
    args.push("--warmup");
    executionEngineLaunchArgOverrides.push("--warmup");
  }
  if (kvUnified) {
    args.push("--kv-unified");
    // Critical: with `--kv-unified` + `--cache-ram`, llama-server defaults `--cache-idle-slots` to ON,
    // which clears idle slot 0's KV/DeltaNet buffer on every slot 1 task! Passing `--no-cache-idle-slots`
    // (when probed supported) keeps slot 0's cached conversation prefix hot in VRAM across slot 1 calls.
    if (caps?.supportsNoCacheIdleSlots === true) {
      args.push("--no-cache-idle-slots");
    }
  }

  // Recurrent-state context checkpointing (`--ctx-checkpoints`) for hybrid-linear Gated DeltaNet
  // models (`Qwen3.5`, `Qwen3.6`, `Qwen3.8-27B`) when probed supported by `llama-server`.
  let ctxCheckpoints: number | null = null;
  if (caps?.supportsCtxCheckpoints === true && cfg.ctxCheckpoints !== null) {
    const requestedCheckpoints =
      typeof cfg.ctxCheckpoints === "number" && Number.isFinite(cfg.ctxCheckpoints)
        ? Math.max(0, Math.min(256, Math.trunc(cfg.ctxCheckpoints)))
        : isDeltaNetRecurrentModel(resolvedModelMeta, cfg.modelId)
          ? resolveDefaultCtxCheckpoints(input.hostRamBytes)
          : null;
    if (requestedCheckpoints !== null && requestedCheckpoints > 0) {
      args.push("--ctx-checkpoints", String(requestedCheckpoints));
      ctxCheckpoints = requestedCheckpoints;
      if (
        caps.supportsCheckpointMinStep === true &&
        typeof cfg.checkpointMinStep === "number" &&
        Number.isFinite(cfg.checkpointMinStep) &&
        cfg.checkpointMinStep >= 0
      ) {
        args.push("--checkpoint-min-step", String(Math.trunc(cfg.checkpointMinStep)));
      }
    }
  }

  // Thinking & template parity: emit `--jinja` and `--reasoning-budget 256` when probed supported.
  const modelSupportsThinking =
    cfg.supportsThinking ?? isThinkingCapableModel(resolvedModelMeta);
  const jinjaEnabled = cfg.enableJinja !== false && caps?.supportsJinja === true;
  if (jinjaEnabled) {
    args.push("--jinja");
  }

  let reasoningBudget: number | null = null;
  if (caps?.supportsReasoningBudget === true) {
    if (
      typeof cfg.reasoningBudget === "number" &&
      Number.isFinite(cfg.reasoningBudget) &&
      cfg.reasoningBudget >= -1
    ) {
      reasoningBudget = Math.trunc(cfg.reasoningBudget);
    } else if (cfg.reasoningBudget !== null && modelSupportsThinking) {
      reasoningBudget = DEFAULT_REASONING_BUDGET;
    }
  }
  if (reasoningBudget !== null) {
    args.push("--reasoning-budget", String(reasoningBudget));
    if (
      reasoningBudget > 0 &&
      caps?.supportsReasoningBudgetMessage === true &&
      cfg.reasoningBudgetMessage !== null
    ) {
      const budgetMessage =
        typeof cfg.reasoningBudgetMessage === "string" && cfg.reasoningBudgetMessage.length > 0
          ? cfg.reasoningBudgetMessage
          : DEFAULT_REASONING_BUDGET_MESSAGE;
      args.push("--reasoning-budget-message", budgetMessage);
    }
  }

  const modelSupportsAudio =
    cfg.supportsAudioInput ?? (unifiedVision && isOmniAudioCapableModel(resolvedModelMeta, cfg.modelId));
  const supportsAudioInput = modelSupportsAudio && caps?.supportsAudioInput === true;

  // Strictly opt-in Zero-PII Static Base-Prefix Cache (`enableStaticBasePrefixCache: false` by default).
  // NEVER emits `--slot-save-path` unless explicitly enabled, prompt passes zero-PII validation,
  // binary advertises `--slot-save-path` (AND `--ctx-checkpoints` for DeltaNet recurrent models),
  // and caller supplies a verified `0o700` cache directory strictly outside sealed `dataDir`.
  let staticBasePrefixCacheActive = false;
  let staticBasePrefixFileName: string | null = null;
  if (cfg.enableStaticBasePrefixCache === true) {
    const promptCheck = validateStaticBasePrefixPrompt(cfg.staticBasePrefixPrompt, {
      ...(input.hostName !== undefined ? { hostName: input.hostName } : {}),
    });
    if (!promptCheck.ok) {
      throw new Error(promptCheck.reason);
    }
    const cacheGate = canUseStaticBasePrefixCache(caps, resolvedModelMeta, cfg.modelId);
    const slotDir = input.staticSlotCacheDir?.trim() || null;
    if (cacheGate.allowed && slotDir) {
      args.push("--slot-save-path", slotDir);
      staticBasePrefixCacheActive = true;
      staticBasePrefixFileName = buildStaticBasePrefixSlotFileName(
        cfg.staticBasePrefixModelSha256?.trim() || cfg.modelPath,
        cfg.staticBasePrefixPrompt as string,
      );
    }
  }

  // Strictly tunneled loopback-only `--rpc` wiring (`llamaRpcTunnel.ts`, CVE-2026-137567).
  const rpcEndpoints: string[] = [];
  const hasRpcTunnels = Array.isArray(cfg.rpcTunnels) && cfg.rpcTunnels.length > 0;
  const hasRawRpcEndpoints = Array.isArray(cfg.rpcEndpoints) && cfg.rpcEndpoints.length > 0;
  if (hasRawRpcEndpoints && !hasRpcTunnels) {
    // Reject raw unauthenticated/non-loopback rpcEndpoints fail-closed!
    for (const rawEp of cfg.rpcEndpoints ?? []) {
      const epCheck = parseStrictLoopbackRpcEndpoint(rawEp);
      if (!epCheck.ok) {
        throw new Error(epCheck.reason);
      }
    }
    throw new Error(
      "Refused llama-rpc (--rpc): raw rpcEndpoints without authenticated rpcTunnels (mTLS cert pin or SSH loopback forward) are forbidden.",
    );
  }
  if (hasRpcTunnels) {
    if (caps?.probed === true && caps.supportsRpc === false) {
      throw new Error(
        "Refused llama-rpc (--rpc): probed llama-server binary does not advertise --rpc support.",
      );
    }
    const rpcResult = buildSafeLlamaRpcArgs({
      llamaCppBuild: input.llamaCppBuild ?? cfg.llamaCppBuild,
      tunnels: cfg.rpcTunnels ?? [],
      handsOff: input.handsOff === true || cfg.handsOff === true,
      manager: input.rpcTunnelManager ?? null,
    });
    if (!rpcResult.ok) {
      throw new Error(rpcResult.reason);
    }
    if (hasRawRpcEndpoints) {
      const allowedSet = new Set(rpcResult.endpoints);
      for (const rawEp of cfg.rpcEndpoints ?? []) {
        const epCheck = parseStrictLoopbackRpcEndpoint(rawEp);
        if (!epCheck.ok) {
          throw new Error(epCheck.reason);
        }
        if (!allowedSet.has(epCheck.endpoint.canonical)) {
          throw new Error(
            `Refused llama-rpc endpoint "${rawEp}": endpoint is not bound to an authenticated rpcTunnel.`,
          );
        }
      }
    }
    args.push(...rpcResult.args);
    rpcEndpoints.push(...rpcResult.endpoints);
  }

  const effectiveQuantProfile = resolveEffectiveQuantProfile({
    ...(cfg.preferredQuant ? { preferredQuant: cfg.preferredQuant } : {}),
    ...(cfg.optInFp4 !== undefined ? { optInFp4: cfg.optInFp4 } : {}),
    ...(cfg.evalNonRegressionVerified !== undefined
      ? { evalNonRegressionVerified: cfg.evalNonRegressionVerified }
      : {}),
    ...(input.fp4ArtifactAvailable !== undefined
      ? { artifactAvailable: input.fp4ArtifactAvailable }
      : {}),
    ...(input.gpuInfo !== undefined ? { gpu: input.gpuInfo } : {}),
    ...(input.fp4Support !== undefined ? { runtimeSupport: input.fp4Support } : {}),
  });

  return {
    args,
    gpuLayers,
    mtpEnabled: effectiveMtpEnabled,
    cpuMoeLayers,
    moeOffloadBlockedByHostRam,
    unifiedVision,
    supportsAudioInput,
    cacheRamMb: emitCacheRam ? requestedCacheRamMb : 0,
    kvKeyPrecision,
    kvValuePrecision,
    asymmetricKvActive,
    rpcEndpoints,
    parallelSlots: effectiveParallelSlots,
    kvUnified,
    jinjaEnabled,
    reasoningBudget,
    modelSupportsThinking,
    staticBasePrefixCacheActive,
    staticBasePrefixFileName,
    turboQuantActive: negotiatedKv.turboQuantActive,
    expectedAttentionActive: negotiatedKv.expectedAttentionActive,
    eagle3Enabled: resolvedSpec?.activeMode === "eagle3",
    activeSpecType,
    activeDraftModelPath,
    draftUbatchSize,
    batchSize: prefillTuning.batchSize,
    ubatchSize: prefillTuning.ubatchSize,
    cacheReuseTokens: prefillTuning.cacheReuseTokens,
    ctxCheckpoints,
    hiddenStateProbeEnabled,
    activeLoraPath,
    activeControlVectorPath,
    effectiveQuantProfile,
    requestedExecutionEngineProfile,
    activeExecutionEngineProfile,
    executionEngineFallbackOccurred: eeResolution.fallbackOccurred,
    executionEngineFallbackCode: eeResolution.fallbackCode,
    executionEngineFallbackReason: eeResolution.fallbackReason,
    executionEngineLaunchArgOverrides,
  };
}

export async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, LOOPBACK_LLAMA_HOST, () => {
      const addr = server.address();
      if (typeof addr === "object" && addr && addr.port > 0) {
        const port = addr.port;
        server.close(() => resolvePort(port));
      } else {
        server.close(() => reject(new Error("Could not allocate 127.0.0.1 port for llama-server.")));
      }
    });
  });
}

async function computeFileSha256Hex(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

export async function verifyManagedLoraFile(
  rawPath: string,
  expectedSha256?: string | null,
): Promise<
  | { ok: true; resolvedPath: string; actualSha256: string | null }
  | { ok: false; reason: string }
> {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0") || trimmed.startsWith("-")) {
    return { ok: false, reason: "Refused SDFT LoRA adapter: invalid file path." };
  }
  const resolvedPath = resolve(trimmed);
  try {
    const st = statSync(resolvedPath);
    if (!st.isFile() || st.size <= 0) {
      return {
        ok: false,
        reason: `Refused SDFT LoRA adapter: "${basename(resolvedPath)}" is not a non-empty regular file.`,
      };
    }
  } catch {
    return {
      ok: false,
      reason: `Refused SDFT LoRA adapter: "${basename(resolvedPath)}" does not exist on disk.`,
    };
  }
  const normalizedExpected = expectedSha256?.trim().toLowerCase() || null;
  if (normalizedExpected) {
    if (!/^[0-9a-f]{64}$/.test(normalizedExpected)) {
      return { ok: false, reason: "Refused SDFT LoRA adapter: invalid expected SHA-256 digest." };
    }
    const actualSha256 = await computeFileSha256Hex(resolvedPath);
    if (actualSha256 !== normalizedExpected) {
      return {
        ok: false,
        reason: `Refused SDFT LoRA adapter "${basename(resolvedPath)}": SHA-256 mismatch (expected ${normalizedExpected.slice(0, 12)}, got ${actualSha256.slice(0, 12)}).`,
      };
    }
    return { ok: true, resolvedPath, actualSha256 };
  }
  return { ok: true, resolvedPath, actualSha256: null };
}

// Re-export execution-engine capability probe primitives from leaf module (zero SCCs).
export {
  executionEngineCapabilitiesFromLlamaCaps,
  parseExecutionEngineHelpOutput,
  probeExecutionEngineCapabilities,
  unprobedExecutionEngineCapabilities,
  type ExecutionEngineCapabilities,
  type ExecutionEngineHelpFlags,
};

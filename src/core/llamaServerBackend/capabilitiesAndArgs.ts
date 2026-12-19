import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, statSync } from "node:fs";
import { createServer } from "node:net";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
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
  buildLlamaCpp10Args,
  findCatalogEntry,
  isMoeCpuOffloadAllowedForHostRam,
  isThinkingCapableModel,
  resolveMtpLaunchConfig,
  type LlamaCliKvPrecision,
  type LlamaCliSupportedFlags,
} from "../models.ts";
import { verifyRwkv7GgufWeights } from "../rwkvRecurrentProfile.ts";
import { buildLlamaServerEnv } from "../visionSidecar.ts";
import {
  checkOmniInferenceModelLicense,
  isOmniAudioCapableModel,
} from "./omniAudio.ts";
import { resolveDefaultCacheRamMb } from "./resourceFootprint.ts";
import {
  buildStaticBasePrefixSlotFileName,
  canUseStaticBasePrefixCache,
  isDeltaNetRecurrentModel,
  validateStaticBasePrefixPrompt,
} from "./staticPrefixCache.ts";
import {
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
    supportsNgramMod: kvSpecCaps.supportsNgramMod,
    supportsNgramMapK4v: kvSpecCaps.supportsNgramMapK4v,
    supportsSpecDraftModel: kvSpecCaps.supportsSpecDraftModel,
    supportsCheckpointMinStep: kvSpecCaps.supportsCheckpointMinStep,
    supportsSpecDraftNMax: kvSpecCaps.supportsSpecDraftNMax,
    supportsHiddenStateProbe: kvSpecCaps.supportsHiddenStateProbe,
    supportsLora: hasHelpFlag(helpText, "--lora"),
    supportsControlVector: hasHelpFlag(helpText, "--control-vector"),
    supportsControlVectorScaled: hasHelpFlag(helpText, "--control-vector-scaled"),
    supportsControlVectorLayerRange: hasHelpFlag(helpText, "--control-vector-layer-range"),
    supportsRpc: hasHelpFlag(helpText, "--rpc"),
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
  const normalized = resolve(absPath);
  const parsed = parse(normalized);
  const rel = normalized.slice(parsed.root.length);
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (parts.length === 0) return false;

  let cur = parsed.root;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    cur = i === 0 ? `${parsed.root}${part}` : `${cur}${cur.endsWith(sep) ? "" : sep}${part}`;
    const isFinal = i === parts.length - 1;
    // macOS standard OS-root symlinks (/var -> /private/var, /tmp -> /private/tmp, /etc -> /private/etc)
    if (
      !isFinal &&
      process.platform === "darwin" &&
      (cur === "/var" || cur === "/tmp" || cur === "/etc")
    ) {
      continue;
    }
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) return false;
      if (isFinal) {
        if (!st.isFile()) return false;
      } else if (!st.isDirectory()) {
        return false;
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT") {
        if (requireTargetExists) return false;
        // Synthetic unit-test paths (not yet on disk): stop once remaining components don't exist,
        // having already verified every existing ancestor directory above is a real non-symlink dir.
        return true;
      }
      return false;
    }
  }
  return true;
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
  ctxCheckpoints: number | null;
  hiddenStateProbeEnabled: boolean;
  activeLoraPath: string | null;
  activeControlVectorPath: string | null;
  effectiveQuantProfile: EffectiveQuantProfileResolution;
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
  const wantsMtp =
    cfg.speculativeMode === "none"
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

  let kvKeyPrecision: LlamaCliKvPrecision = asymmetricKvActive
    ? (cfg.kvCacheKeyPrecision ?? "q8_0")
    : (cfg.kvCacheKeyPrecision ?? cfg.kvCachePrecision ?? mtpResolved.mainKvKeyPrecision);
  const requestedKvVal: LlamaCliKvPrecision = asymmetricKvActive
    ? (cfg.kvCacheValuePrecision ?? "q4_0")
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
    cfg.speculativeMode !== undefined &&
    cfg.speculativeMode !== "none" &&
    cfg.speculativeMode !== "mtp" &&
    cfg.speculativeMode !== "draft-mtp,ngram-mod"
      ? cfg.speculativeMode
      : null;

  const safeDraftModelPath = isSafeDraftModelGgufPath(cfg.draftModelPath)
    ? cfg.draftModelPath.trim()
    : null;

  let baseArgs = buildLlamaCpp10Args({
    modelPath: cfg.modelPath,
    contextSize: effectiveContextSize,
    draftModelPath:
      mtpResolved.enabled || cfg.speculativeMode === "none" || nonMtpExplicitSpecMode !== null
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

  // Phase v7.0 unified `--spec-type` speculative decoding chains (`ngram-mod`, `ngram-map-k4v`,
  // `draft-simple`, `draft-eagle3`, `external_draft`) — capability-gated via `kvCompression.ts`.
  const resolvedSpec =
    nonMtpExplicitSpecMode !== null
      ? resolveSpeculativeDecodingArgs({
          mode: nonMtpExplicitSpecMode,
          draftTokens: cfg.mtpDraftTokens ?? 3,
          draftModelPath: safeDraftModelPath,
          capabilities: caps,
        })
      : null;
  if (resolvedSpec && resolvedSpec.activeMode !== "none" && resolvedSpec.cliArgs.length > 0) {
    baseArgs = stripCliFlagPair(stripCliFlagPair(baseArgs, "-md"), "--spec-draft-model");
    baseArgs.push(...resolvedSpec.cliArgs);
  }
  const activeSpecType = mtpResolved.enabled
    ? useMtpNgramChain
      ? "draft-mtp,ngram-mod"
      : "draft-mtp"
    : (resolvedSpec?.specTypeString ??
      (cfg.speculativeMode !== "none" && safeDraftModelPath !== null ? "external_draft" : "none"));

  const args: string[] = [
    ...baseArgs,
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

  const mmprojPath = cfg.mmprojPath?.trim() || null;
  const unifiedVision = mmprojPath !== null;
  if (mmprojPath) {
    args.push("--mmproj", mmprojPath);
    if (gpuLayers === "0") {
      args.push("--no-mmproj-offload");
    }
  }

  // Dual-slot isolation (`-np 2` + `--kv-unified` when probed supported and MTP does not force `-np 1`):
  // Slot 0 holds the persistent conversation KV/DeltaNet prefix; Slot 1 handles stateless vision & decide().
  const effectiveParallelSlots = mtpResolved.enabled
    ? 1
    : typeof cfg.parallelSlots === "number" && cfg.parallelSlots >= 1
      ? Math.min(8, Math.floor(cfg.parallelSlots))
      : 2;
  if (!mtpResolved.enabled) {
    args.push("-np", String(effectiveParallelSlots));
  }
  const kvUnified =
    !mtpResolved.enabled &&
    effectiveParallelSlots >= 2 &&
    caps?.supportsKvUnified === true;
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
          ? 32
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
    mtpEnabled: mtpResolved.enabled,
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
    ctxCheckpoints,
    hiddenStateProbeEnabled,
    activeLoraPath,
    activeControlVectorPath,
    effectiveQuantProfile,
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

// ─── Phase v8.2 Track 1: execution-engine capability probe ──────────────────────

/** Help-text flags that would indicate mainline `llama-server` block-diffusion decoding. */
const BLOCK_DIFFUSION_SERVER_FLAGS = [
  "--diffusion-steps",
  "--diffusion-block-length",
  "--diffusion-algorithm",
  "--block-diffusion",
] as const;

export interface ExecutionEngineHelpFlags {
  readonly supportsBlockDiffusion: boolean;
  readonly supportsFp8Kv: boolean;
  readonly supportsMtp: boolean;
  readonly supportsAotWarmup: boolean;
  readonly supportsGbnf: boolean;
  readonly supportsNgramMod: boolean;
  readonly supportsSpecDraftNMax: boolean;
  readonly supportsSlotSavePath: boolean;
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
    supportsSlotSavePath: hasHelpFlag(helpText, "--slot-save-path"),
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
    supportsSlotSavePath: false,
    specTypes: [],
    kvCacheTypes: [],
    blockDiffusionDraftSpecTypes: [],
    diffusionCliPresent: false,
    supportsRwkv7: false,
    rwkv7Reason: reason,
    rwkv7StateBytes: null,
    blockDiffusionReason: reason,
    probedAtMs: 0,
  };
}

/**
 * Probes the installed `llama-server` (`--help` + `--version`, `execFile`, zero shell, bounded
 * timeout) and an optional opt-in RWKV-7 GGUF header. RWKV-7 is reported supported only when the
 * binary probed cleanly AND the configured GGUF header is verified as `rwkv7`; block-diffusion is
 * reported only when the server itself advertises diffusion decoding flags.
 */
export async function probeExecutionEngineCapabilities(
  binaryPath: string | null,
  options?: {
    readonly execFileImpl?: ExecFileHelpFn;
    readonly timeoutMs?: number;
    readonly rwkvModelPath?: string | null;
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
  return {
    ...flags,
    probed: true,
    binaryPath,
    versionLine,
    diffusionCliPresent,
    supportsRwkv7: rwkv.verified,
    rwkv7Reason: rwkv.reason,
    rwkv7StateBytes: rwkv.stateBytes,
    blockDiffusionReason: flags.supportsBlockDiffusion
      ? "llama-server advertises block-diffusion decoding flags."
      : `Installed llama-server advertises no block-diffusion decoding flags${
          diffusionCliPresent ? " (llama-diffusion-cli is an example CLI, not server decoding)" : ""
        }${flags.blockDiffusionDraftSpecTypes.length > 0 ? `; ${flags.blockDiffusionDraftSpecTypes.join("/")} is a speculative drafter, not Fast-dLLM v2 decoding` : ""}.`,
    probedAtMs: now(),
  };
}

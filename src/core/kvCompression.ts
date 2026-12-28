import { isAbsolute } from "node:path";

/**
 * H2.2 KV-Cache Compression, TurboQuant (`tq3_0`) / Expected Attention Capability Detection,
 * `-ctk`/`-ctv` Negotiation & EAGLE-3 / MTP Speculative Decoding CLI Flag Synthesis.
 *
 * Preserves `estimateLongHorizonMissionKv` (3/4-bit mission footprint estimator) while upgrading
 * `kvCompression.ts` into the authoritative capability negotiator wired into `llamaServerBackend.ts`.
 */

export type KvQuantBits = 3 | 4;

export type NegotiatedKvCacheType = "f16" | "f8_e4m3" | "q8_0" | "q4_0" | "tq3_0";

export type SpeculativeDecodingMode =
  | "auto"
  | "none"
  | "mtp"
  | "eagle3"
  | "external_draft"
  | "ngram-mod"
  | "ngram-map-k4v"
  | "draft-simple"
  | "draft-dflash"
  | "draft-dflash2"
  | "draft-mtp,ngram-mod";

export interface KvAndSpeculativeCapabilities {
  supportsCacheTypeK: boolean;
  supportsCacheTypeV: boolean;
  supportsFlashAttn: boolean;
  supportsAsymmetricKv: boolean;
  /** True when `llama-server --help` advertises TurboQuant 3-bit KV (`tq3_0` / `turboquant`). */
  supportsTurboQuant3: boolean;
  /** True when `llama-server --help` advertises Expected Attention / KV-press compression. */
  supportsExpectedAttention: boolean;
  /** True when `--spec-type` is advertised. */
  supportsSpecType: boolean;
  /** True when `--spec-type draft-mtp` is supported. */
  supportsMtp: boolean;
  /** True when `--spec-type draft-eagle3` is advertised. */
  supportsEagle3: boolean;
  /** True when `--spec-type draft-simple` is advertised. */
  supportsDraftSimple?: boolean;
  /** True when `--spec-type draft-dflash` block-diffusion drafter is advertised. */
  supportsDflash?: boolean;
  /** True when `--spec-type draft-dflash2` block-diffusion drafter is advertised. */
  supportsDflash2?: boolean;
  /** True when `--spec-type ngram-mod` is advertised. */
  supportsNgramMod?: boolean;
  /** True when `--spec-type ngram-map-k4v` is advertised. */
  supportsNgramMapK4v?: boolean;
  /** True when `--spec-draft-model` or `-md` is advertised. */
  supportsSpecDraftModel?: boolean;
  /** True when `--spec-draft-n-max` (current upstream flag; `--draft-max` was removed) is advertised. */
  supportsSpecDraftNMax: boolean;
  /** True when `--spec-draft-n-min` (current upstream flag; `--draft-min` was removed) is advertised. */
  supportsSpecDraftNMin?: boolean;
  /** True when `--spec-draft-p-min` / `--draft-p-min` is advertised. */
  supportsSpecDraftPMin?: boolean;
  /** True when `--spec-draft-n-ubatch` (the draft's own micro-batch) is advertised. */
  supportsSpecDraftNUbatch?: boolean;
  /** True when `--spec-draft-ngl` / `-ngld` / `--gpu-layers-draft` is advertised. */
  supportsSpecDraftNgl?: boolean;
  /** True when `--spec-draft-sampling {greedy,probabilistic}` lossless rejection sampling is advertised. */
  supportsSpecDraftSampling?: boolean;
  /** True when `-b` / `--batch-size` is advertised. */
  supportsBatchSize?: boolean;
  /** True when `-ub` / `--ubatch-size` is advertised. */
  supportsUbatchSize?: boolean;
  /** True when `--cache-reuse` suffix KV reuse is advertised. */
  supportsCacheReuse?: boolean;
  /** True when `--ctx-checkpoints` recurrent state checkpointing is advertised. */
  supportsCtxCheckpoints?: boolean;
  /** True when `--checkpoint-min-step` is advertised. */
  supportsCheckpointMinStep?: boolean;
  /** True when `--enable-hidden-state-probe` (patched loopback SEP/Lookback Lens endpoint) is advertised. */
  supportsHiddenStateProbe: boolean;
}

export interface KvCacheNegotiationInput {
  contextSize: number;
  flashAttention: boolean;
  capabilities?: Partial<KvAndSpeculativeCapabilities> | null;
  preferTurboQuant?: boolean;
  preferExpectedAttention?: boolean;
  asymmetricKv?: boolean;
  requestedKeyType?: NegotiatedKvCacheType | null;
  requestedValueType?: NegotiatedKvCacheType | null;
}

export interface KvCacheNegotiationPlan {
  keyType: NegotiatedKvCacheType;
  valueType: NegotiatedKvCacheType;
  flashAttention: boolean;
  turboQuantActive: boolean;
  expectedAttentionActive: boolean;
  asymmetricActive: boolean;
  cliArgs: string[];
  estimatedCompressionRatio: number;
  reason: string;
}

export interface SpeculativeDecodingArgsInput {
  mode: SpeculativeDecodingMode;
  draftTokens?: number;
  draftTokensMin?: number | null;
  draftPMin?: number | null;
  draftGpuLayers?: number | "all" | "auto" | "0" | null;
  /** Speculative sampling mode (`"probabilistic"` lossless rejection sampling unlocks +35-55% at T=0.7). */
  draftSampling?: "probabilistic" | "greedy" | null;
  /** When true (b13559+ with `--kv-unified`), MTP keeps caller's `-np` instead of forcing `-np 1`. */
  allowParallelSlots?: boolean;
  draftModelPath?: string | null;
  /** `-np` of the launch: every slot drafts in one batch, so it sizes the draft's micro-batch. */
  parallelSlots?: number;
  capabilities?: Partial<KvAndSpeculativeCapabilities> | null;
  mtpDraftKvPrecision?: "f16" | "q8_0";
}

export interface SpeculativeDecodingArgsResult {
  activeMode: SpeculativeDecodingMode;
  /** Effective upstream `--spec-type` token/chain (or `"none"` when disabled). */
  specTypeString?: string;
  /** `--spec-draft-n-ubatch` among `cliArgs`; absent when the draft inherits the main `-ub`. */
  draftUbatchSize?: number | null;
  cliArgs: string[];
  reason: string;
}

export interface SpeculativeAcceptanceObservation {
  draftN: number;
  draftNAccepted: number;
  hasActiveTools?: boolean;
  predictedPerSecond?: number | null;
}

export interface SpeculativeAcceptanceSnapshot {
  specType: string;
  observedSteps: number;
  totalDrafted: number;
  totalAccepted: number;
  rollingAcceptanceRate: number | null;
  minBreakEvenRate: number;
  autoDisabled: boolean;
  disableReason: string | null;
}

/**
 * Live speculative-decoding acceptance-rate monitor with automatic break-even fallback.
 *
 * Monitors server-returned `timings.draft_n` and `timings.draft_n_accepted` over a rolling
 * window of generation steps. If GBNF/tool schemas or low-agreement prose push acceptance below
 * the break-even floor (default `0.35`, `0.45` for external draft models, `0.12` for native MTP, `0.06` for DFlash/DFlash2),
 * trips `autoDisabled = true` so subsequent turns/restarts disable speculation automatically
 * rather than paying negative net speedup.
 */
export class SpeculativeAcceptanceTracker {
  private readonly specType: string;
  private readonly minBreakEvenRate: number;
  private readonly minSampleSteps: number;
  private readonly minDraftedTokens: number;
  private readonly windowSize: number;
  private readonly window: { draftN: number; draftNAccepted: number; hasActiveTools: boolean }[] = [];
  private observedSteps = 0;
  private totalDrafted = 0;
  private totalAccepted = 0;
  private autoDisabled = false;
  private disableReason: string | null = null;

  constructor(options: {
    specType?: string;
    minBreakEvenRate?: number;
    minSampleSteps?: number;
    minDraftedTokens?: number;
    windowSize?: number;
  } = {}) {
    this.specType = (options.specType ?? "none").trim() || "none";
    // DFlash/DFlash2 parallel block drafters (n=15 on Muse-Glimmer) deliver 2.05x+ speedup even
    // at 0.087-0.101 acceptance on long prose, so keep their break-even floor at 0.06.
    // Native MTP heads (`draft-mtp`, including standalone `mtp-Qwen4-35B`) stay net-positive even
    // during short-reply dips to ~0.26 acceptance (129.8 vs 114.1 tok/s); true break-even is ~10-12%.
    const defaultFloor = this.specType.includes("draft-dflash")
      ? 0.06
      : this.specType.includes("draft-mtp")
        ? 0.12
        : this.specType.includes("draft-simple") || this.specType === "external_draft"
          ? 0.45
          : 0.35;
    this.minBreakEvenRate = Math.max(
      0.05,
      Math.min(0.95, options.minBreakEvenRate ?? defaultFloor),
    );
    this.minSampleSteps = Math.max(1, Math.trunc(options.minSampleSteps ?? 3));
    this.minDraftedTokens = Math.max(4, Math.trunc(options.minDraftedTokens ?? 24));
    this.windowSize = Math.max(3, Math.trunc(options.windowSize ?? 8));
  }

  /** Records a completed step's speculative draft statistics. Returns `true` if auto-fallback tripped. */
  observe(obs: SpeculativeAcceptanceObservation): boolean {
    if (this.specType === "none") return false;
    const draftN = Math.max(0, Math.trunc(Number.isFinite(obs.draftN) ? obs.draftN : 0));
    const draftNAccepted = Math.max(
      0,
      Math.min(draftN, Math.trunc(Number.isFinite(obs.draftNAccepted) ? obs.draftNAccepted : 0)),
    );
    if (draftN <= 0) return this.autoDisabled;

    this.observedSteps += 1;
    this.totalDrafted += draftN;
    this.totalAccepted += draftNAccepted;
    this.window.push({
      draftN,
      draftNAccepted,
      hasActiveTools: obs.hasActiveTools === true,
    });
    while (this.window.length > this.windowSize) {
      this.window.shift();
    }

    const winDrafted = this.window.reduce((s, item) => s + item.draftN, 0);
    const winAccepted = this.window.reduce((s, item) => s + item.draftNAccepted, 0);
    if (
      !this.autoDisabled &&
      this.window.length >= this.minSampleSteps &&
      winDrafted >= this.minDraftedTokens
    ) {
      const rate = winAccepted / winDrafted;
      if (rate < this.minBreakEvenRate) {
        this.autoDisabled = true;
        const toolSteps = this.window.filter((w) => w.hasActiveTools).length;
        this.disableReason =
          `Auto-disabled speculative decoding (${this.specType}): rolling acceptance ${(rate * 100).toFixed(1)}% ` +
          `(${winAccepted}/${winDrafted} tokens across ${this.window.length} steps, ${toolSteps} with tools) ` +
          `fell below ${(this.minBreakEvenRate * 100).toFixed(0)}% break-even threshold.`;
      }
    }
    return this.autoDisabled;
  }

  isDisabled(): boolean {
    return this.autoDisabled;
  }

  reset(): void {
    this.window.length = 0;
    this.observedSteps = 0;
    this.totalDrafted = 0;
    this.totalAccepted = 0;
    this.autoDisabled = false;
    this.disableReason = null;
  }

  getSnapshot(): SpeculativeAcceptanceSnapshot {
    const winDrafted = this.window.reduce((s, item) => s + item.draftN, 0);
    const winAccepted = this.window.reduce((s, item) => s + item.draftNAccepted, 0);
    const rollingAcceptanceRate =
      winDrafted > 0 ? Number((winAccepted / winDrafted).toFixed(4)) : null;
    return {
      specType: this.specType,
      observedSteps: this.observedSteps,
      totalDrafted: this.totalDrafted,
      totalAccepted: this.totalAccepted,
      rollingAcceptanceRate,
      minBreakEvenRate: this.minBreakEvenRate,
      autoDisabled: this.autoDisabled,
      disableReason: this.disableReason,
    };
  }
}

function hasCliHelpFlag(helpText: string, flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[\\s,])${escaped}(?=$|[\\s,=])`, "m").test(helpText);
}

/** Estimates multi-week mission KV VRAM footprint comparing FP16 baseline vs 3/4-bit KV quantization. */
export function estimateLongHorizonMissionKv(params: {
  totalTokens: number;
  kvBytesPerToken: number;
  bits: KvQuantBits;
}): {
  fp16Mb: number;
  compressedMb: number;
  savedMb: number;
  compressionRatio: number;
} {
  const tokens = Math.max(0, Math.round(params.totalTokens));
  const fp16Bytes = tokens * Math.max(1024, params.kvBytesPerToken);
  // FP16 = 16 bits/element; compressed = bits/element + ~4% per-block RMS scale metadata
  const ratioFactor = (params.bits / 16) * 1.04;
  const compressedBytes = fp16Bytes * ratioFactor;
  const fp16Mb = Number((fp16Bytes / (1024 * 1024)).toFixed(2));
  const compressedMb = Number((compressedBytes / (1024 * 1024)).toFixed(2));
  return {
    fp16Mb,
    compressedMb,
    savedMb: Number(Math.max(0, fp16Mb - compressedMb).toFixed(2)),
    compressionRatio: Number((fp16Bytes / Math.max(1, compressedBytes)).toFixed(2)),
  };
}

/**
 * Probes `llama-server --help` output for KV-cache compression (`-ctk`/`-ctv`/`-fa`, TurboQuant
 * `tq3_0`, Expected Attention), speculative decoding (`draft-mtp`, `draft-eagle3`,
 * `--spec-draft-n-max`), and patched `--enable-hidden-state-probe` support.
 */
export function probeKvAndSpeculativeCapabilities(helpText: string): KvAndSpeculativeCapabilities {
  const supportsCacheTypeK =
    hasCliHelpFlag(helpText, "-ctk") || hasCliHelpFlag(helpText, "--cache-type-k");
  const supportsCacheTypeV =
    hasCliHelpFlag(helpText, "-ctv") || hasCliHelpFlag(helpText, "--cache-type-v");
  const supportsFlashAttn =
    hasCliHelpFlag(helpText, "-fa") || hasCliHelpFlag(helpText, "--flash-attn");
  const supportsSpecType = hasCliHelpFlag(helpText, "--spec-type");
  const supportsTurboQuant3 =
    supportsCacheTypeK &&
    supportsCacheTypeV &&
    /\b(?:tq3_0|turboquant(?:_3)?|polarquant)\b/i.test(helpText);
  const supportsExpectedAttention =
    hasCliHelpFlag(helpText, "--kv-compress") ||
    hasCliHelpFlag(helpText, "--expected-attention") ||
    /\bexpected[-_]attention\b/i.test(helpText);
  const supportsMtp =
    supportsSpecType && (/\bdraft-mtp\b/i.test(helpText) || !/\bdraft-eagle3\b/i.test(helpText));
  const supportsEagle3 =
    supportsSpecType && /\b(?:draft-eagle3|eagle-?3)\b/i.test(helpText);
  const supportsDraftSimple =
    supportsSpecType && /\bdraft-simple\b/i.test(helpText);
  const supportsDflash =
    supportsSpecType && /\bdraft-dflash\b/i.test(helpText);
  const supportsDflash2 =
    supportsSpecType && /\bdraft-dflash2\b/i.test(helpText);
  const supportsNgramMod =
    supportsSpecType && /\bngram-mod\b/i.test(helpText);
  const supportsNgramMapK4v =
    supportsSpecType && /\bngram-map-k4v\b/i.test(helpText);
  const supportsSpecDraftModel =
    hasCliHelpFlag(helpText, "--spec-draft-model") ||
    hasCliHelpFlag(helpText, "-md") ||
    hasCliHelpFlag(helpText, "--model-draft");
  const supportsSpecDraftNMax = hasCliHelpFlag(helpText, "--spec-draft-n-max");
  const supportsSpecDraftNMin = hasCliHelpFlag(helpText, "--spec-draft-n-min");
  const supportsSpecDraftPMin =
    hasCliHelpFlag(helpText, "--spec-draft-p-min") || hasCliHelpFlag(helpText, "--draft-p-min");
  const supportsSpecDraftNUbatch = hasCliHelpFlag(helpText, "--spec-draft-n-ubatch");
  const supportsSpecDraftNgl =
    hasCliHelpFlag(helpText, "--spec-draft-ngl") ||
    hasCliHelpFlag(helpText, "-ngld") ||
    hasCliHelpFlag(helpText, "--gpu-layers-draft") ||
    hasCliHelpFlag(helpText, "--n-gpu-layers-draft");
  const supportsSpecDraftSampling = hasCliHelpFlag(helpText, "--spec-draft-sampling");
  const supportsBatchSize =
    hasCliHelpFlag(helpText, "-b") || hasCliHelpFlag(helpText, "--batch-size");
  const supportsUbatchSize =
    hasCliHelpFlag(helpText, "-ub") || hasCliHelpFlag(helpText, "--ubatch-size");
  const supportsCacheReuse = hasCliHelpFlag(helpText, "--cache-reuse");
  const supportsCtxCheckpoints =
    hasCliHelpFlag(helpText, "--ctx-checkpoints") ||
    hasCliHelpFlag(helpText, "--swa-checkpoints") ||
    hasCliHelpFlag(helpText, "-ctxcp");
  const supportsCheckpointMinStep =
    hasCliHelpFlag(helpText, "--checkpoint-min-step") || hasCliHelpFlag(helpText, "-cms");
  const supportsHiddenStateProbe = hasCliHelpFlag(helpText, "--enable-hidden-state-probe");

  return {
    supportsCacheTypeK,
    supportsCacheTypeV,
    supportsFlashAttn,
    supportsAsymmetricKv: supportsCacheTypeK && supportsCacheTypeV && supportsFlashAttn,
    supportsTurboQuant3,
    supportsExpectedAttention,
    supportsSpecType,
    supportsMtp,
    supportsEagle3,
    supportsDraftSimple,
    supportsDflash,
    supportsDflash2,
    supportsNgramMod,
    supportsNgramMapK4v,
    supportsSpecDraftModel,
    supportsSpecDraftNMax,
    supportsSpecDraftNMin,
    supportsSpecDraftPMin,
    supportsSpecDraftNUbatch,
    supportsSpecDraftNgl,
    supportsSpecDraftSampling,
    supportsBatchSize,
    supportsUbatchSize,
    supportsCacheReuse,
    supportsCtxCheckpoints,
    supportsCheckpointMinStep,
    supportsHiddenStateProbe,
  };
}

function kvTypeCompressionRatio(keyType: NegotiatedKvCacheType, valueType: NegotiatedKvCacheType): number {
  const bitsFor = (t: NegotiatedKvCacheType): number => {
    switch (t) {
      case "tq3_0":
        return 3.12;
      case "q4_0":
        return 4.5;
      case "q8_0":
      case "f8_e4m3":
        return 8.5;
      case "f16":
      default:
        return 16;
    }
  };
  const avgBits = (bitsFor(keyType) + bitsFor(valueType)) / 2;
  return Number((16 / Math.max(1, avgBits)).toFixed(2));
}

/**
 * Negotiates optimal safe `-ctk`/`-ctv`/`-fa` KV cache types based on probed binary capabilities:
 * - Selects TurboQuant (`-ctk tq3_0 -ctv tq3_0 -fa on`) when explicitly enabled AND advertised.
 * - Falls back to asymmetric `-ctk q8_0 -ctv q4_0 -fa on` for 64k+ context or asymmetric opt-in.
 * - Strictly enforces the Vulkan/CUDA safety invariant that quantized Value caches are NEVER
 *   emitted when `flashAttention === false`.
 */
export function negotiateKvCachePlan(input: KvCacheNegotiationInput): KvCacheNegotiationPlan {
  const caps = input.capabilities ?? null;
  const canKey = caps?.supportsCacheTypeK ?? true;
  const canVal = caps?.supportsCacheTypeV ?? true;
  const canFa = caps?.supportsFlashAttn ?? true;
  const flashOn = input.flashAttention && canFa;

  const wantsTq3 = input.preferTurboQuant === true || input.requestedKeyType === "tq3_0";
  const turboQuantActive =
    wantsTq3 && flashOn && canKey && canVal && caps?.supportsTurboQuant3 === true;

  const expectedAttentionActive =
    input.preferExpectedAttention === true && caps?.supportsExpectedAttention === true;

  let keyType: NegotiatedKvCacheType;
  let valueType: NegotiatedKvCacheType;
  let asymmetricActive = false;
  let reason: string;

  if (turboQuantActive) {
    keyType = "tq3_0";
    valueType = "tq3_0";
    reason = "TurboQuant 3-bit KV cache active (-ctk tq3_0 -ctv tq3_0 -fa on).";
  } else {
    const wantsAsym =
      input.asymmetricKv !== false &&
      flashOn &&
      (input.asymmetricKv === true || input.contextSize >= 65_536);
    if (wantsAsym && canKey && canVal) {
      keyType =
        input.requestedKeyType && input.requestedKeyType !== "tq3_0"
          ? input.requestedKeyType
          : "q8_0";
      valueType =
        input.requestedValueType && input.requestedValueType !== "tq3_0"
          ? input.requestedValueType
          : "q4_0";
      asymmetricActive = keyType !== valueType;
      reason = wantsTq3
        ? "TurboQuant tq3_0 not advertised by binary; fell back to asymmetric KV (-ctk q8_0 -ctv q4_0 -fa on)."
        : `Asymmetric KV negotiated (-ctk ${keyType} -ctv ${valueType} -fa on) for ${input.contextSize} ctx.`;
    } else if (canKey && canVal && flashOn) {
      keyType =
        input.requestedKeyType && input.requestedKeyType !== "tq3_0"
          ? input.requestedKeyType
          : "q8_0";
      valueType =
        input.requestedValueType && input.requestedValueType !== "tq3_0"
          ? input.requestedValueType
          : keyType;
      reason = `Uniform quantized KV negotiated (-ctk ${keyType} -ctv ${valueType} -fa on).`;
    } else {
      keyType = canKey && input.requestedKeyType === "q8_0" ? "q8_0" : "f16";
      valueType = "f16";
      reason =
        "Flash attention or quantized KV flags unavailable; kept safe unquantized Value cache (f16).";
    }
  }

  const cliArgs: string[] = [];
  if (canFa) {
    cliArgs.push("-fa", flashOn ? "on" : "off");
  }
  if (canKey && canVal && (keyType !== "f16" || valueType !== "f16")) {
    cliArgs.push("-ctk", keyType, "-ctv", valueType);
  }
  if (expectedAttentionActive) {
    cliArgs.push("--kv-compress", "expected-attention");
  }

  return {
    keyType,
    valueType,
    flashAttention: flashOn,
    turboQuantActive,
    expectedAttentionActive,
    asymmetricActive,
    cliArgs,
    estimatedCompressionRatio: kvTypeCompressionRatio(keyType, valueType),
    reason,
  };
}

export function isSafeDraftModelGgufPath(rawPath: string | null | undefined): rawPath is string {
  if (!rawPath) return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("-")) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return false;
  const absolute = isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!absolute) return false;
  if (!/\.gguf$/i.test(trimmed)) return false;
  return true;
}

/** The smallest micro-batch a DFlash draft is given; the size its VRAM was measured with. */
export const DFLASH_DRAFT_MIN_UBATCH = 128;
/** The draft lengths `resolveSpeculativeDecodingArgs` allows. */
const MAX_DRAFT_TOKENS = 16;

function clampDraftTokens(draftTokens: number | undefined): number {
  return Math.min(MAX_DRAFT_TOKENS, Math.max(1, Math.trunc(draftTokens ?? 3)));
}

/**
 * The micro-batch (`--spec-draft-n-ubatch`) a DFlash draft gets, or null when it keeps the main
 * model's. Left alone, the draft's compute buffer grows with the main `-ub`, some 1.6 GiB at 1024
 * for nothing. llama-server aborts when one draft step of all slots, `slots * (length + 1)`
 * tokens, does not fit in it, so it is never below that; and never passed to a server whose
 * `--help` does not list the flag, which would refuse to start.
 */
export function resolveDflashDraftUbatchSize(input: {
  readonly specType: string | null | undefined;
  readonly draftTokens: number | undefined;
  readonly parallelSlots: number | undefined;
  readonly capabilities: Partial<KvAndSpeculativeCapabilities> | null | undefined;
}): number | null {
  if (input.specType !== "draft-dflash" && input.specType !== "draft-dflash2") return null;
  if (input.capabilities?.supportsSpecDraftNUbatch !== true) return null;
  // Without the length flag the server keeps a length of its own: size for the longest.
  const length =
    input.capabilities.supportsSpecDraftNMax === false
      ? MAX_DRAFT_TOKENS
      : clampDraftTokens(input.draftTokens);
  const slots = Math.max(1, Math.trunc(input.parallelSlots ?? 8));
  return Math.max(DFLASH_DRAFT_MIN_UBATCH, slots * (length + 1));
}

/**
 * How a launch would run a pinned draft, for `speculativeDraftVramGb`. Shared by the launcher and
 * the hardware tuner, so that both admit the same drafts.
 */
export function pinnedDraftLaunchShape(
  asset: { readonly specType: string; readonly recommendedDraftMax: number },
  launch: {
    readonly capabilities: Partial<KvAndSpeculativeCapabilities> | null | undefined;
    readonly parallelSlots: number;
    readonly draftTokens?: number;
  },
): { readonly draftUbatchSize: number | null; readonly parallelSlots: number } {
  return {
    draftUbatchSize: resolveDflashDraftUbatchSize({
      specType: asset.specType,
      draftTokens: launch.draftTokens ?? asset.recommendedDraftMax,
      parallelSlots: launch.parallelSlots,
      capabilities: launch.capabilities,
    }),
    parallelSlots: launch.parallelSlots,
  };
}

/**
 * Synthesizes verified speculative decoding CLI flags for `llama-server`:
 * - EAGLE-3: `--spec-type draft-eagle3 --spec-draft-n-max N -md <draftModelPath>`
 * - Native MTP: `--spec-type draft-mtp --spec-draft-n-max N -np 1 --cache-type-k-draft f16 --cache-type-v-draft f16`
 * - External draft: `-md <draftModelPath> --spec-draft-n-max N`
 * Always uses current upstream `--spec-draft-n-max` (never removed `--draft-max`) and validates
 * `draftModelPath` strictly (absolute `.gguf`, no leading `-` or control characters).
 */
export function resolveSpeculativeDecodingArgs(
  input: SpeculativeDecodingArgsInput,
): SpeculativeDecodingArgsResult {
  const caps = input.capabilities ?? null;
  const nMax = clampDraftTokens(input.draftTokens);
  const nMin =
    typeof input.draftTokensMin === "number" &&
    Number.isFinite(input.draftTokensMin) &&
    input.draftTokensMin >= 1
      ? Math.min(nMax, Math.trunc(input.draftTokensMin))
      : null;
  const pMin =
    typeof input.draftPMin === "number" &&
    Number.isFinite(input.draftPMin) &&
    input.draftPMin > 0 &&
    input.draftPMin < 1
      ? Number(input.draftPMin.toFixed(2))
      : null;
  const draftNgl =
    input.draftGpuLayers === "all" || input.draftGpuLayers === "auto" || input.draftGpuLayers === "0"
      ? input.draftGpuLayers
      : typeof input.draftGpuLayers === "number" &&
          Number.isFinite(input.draftGpuLayers) &&
          input.draftGpuLayers >= 0
        ? String(Math.min(999, Math.trunc(input.draftGpuLayers)))
        : null;
  const rawDraftPath = input.draftModelPath?.trim() || null;

  const draftSampling =
    input.draftSampling === "greedy" || input.draftSampling === "probabilistic"
      ? input.draftSampling
      : input.draftSampling === null
        ? null
        : "probabilistic";

  const appendOptionalDraftTuningArgs = (args: string[]): void => {
    if (draftNgl !== null && (!caps || caps.supportsSpecDraftNgl === true)) {
      args.push("-ngld", draftNgl);
    }
    if (!caps || caps.supportsSpecDraftNMax !== false) {
      args.push("--spec-draft-n-max", String(nMax));
    }
    if (nMin !== null && (!caps || caps.supportsSpecDraftNMin === true)) {
      args.push("--spec-draft-n-min", String(nMin));
    }
    if (pMin !== null && (!caps || caps.supportsSpecDraftPMin === true)) {
      args.push("--spec-draft-p-min", String(pMin));
    }
    if (draftSampling !== null && caps?.supportsSpecDraftSampling === true) {
      args.push("--spec-draft-sampling", draftSampling);
    }
  };

  if (input.mode === "none" || input.mode === "auto") {
    return {
      activeMode: "none",
      specTypeString: "none",
      cliArgs: [],
      reason: "Speculative decoding disabled.",
    };
  }

  if (input.mode === "ngram-mod") {
    if (caps && (caps.supportsSpecType === false || caps.supportsNgramMod === false)) {
      return {
        activeMode: "none",
        specTypeString: "none",
        cliArgs: [],
        reason: "ngram-mod (--spec-type ngram-mod) is not advertised by this llama-server binary.",
      };
    }
    return {
      activeMode: "ngram-mod",
      specTypeString: "ngram-mod",
      cliArgs: ["--spec-type", "ngram-mod"],
      reason: "Prompt-lookup speculative decoding enabled (--spec-type ngram-mod).",
    };
  }

  if (input.mode === "ngram-map-k4v") {
    if (caps && (caps.supportsSpecType === false || caps.supportsNgramMapK4v === false)) {
      return {
        activeMode: "none",
        specTypeString: "none",
        cliArgs: [],
        reason: "ngram-map-k4v (--spec-type ngram-map-k4v) is not advertised by this llama-server binary.",
      };
    }
    return {
      activeMode: "ngram-map-k4v",
      specTypeString: "ngram-map-k4v",
      cliArgs: ["--spec-type", "ngram-map-k4v"],
      reason: "N-gram k4v speculative decoding enabled (--spec-type ngram-map-k4v).",
    };
  }

  if (input.mode === "eagle3") {
    if (caps && caps.supportsEagle3 !== true) {
      return {
        activeMode: "none",
        specTypeString: "none",
        cliArgs: [],
        reason: "EAGLE-3 (--spec-type draft-eagle3) is not advertised by this llama-server binary.",
      };
    }
    if (!isSafeDraftModelGgufPath(rawDraftPath)) {
      return {
        activeMode: "none",
        specTypeString: "none",
        cliArgs: [],
        reason:
          "EAGLE-3 speculative decoding rejected invalid draftModelPath (must be an absolute .gguf path without leading '-' or control characters).",
      };
    }
    const args = ["--spec-type", "draft-eagle3", "-md", rawDraftPath];
    if (!caps || caps.supportsSpecDraftNMax !== false) {
      args.push("--spec-draft-n-max", String(nMax));
    }
    return {
      activeMode: "eagle3",
      specTypeString: "draft-eagle3",
      cliArgs: args,
      reason: `EAGLE-3 speculative decoding enabled (--spec-type draft-eagle3, n_max=${nMax}).`,
    };
  }

  if (input.mode === "draft-dflash" || input.mode === "draft-dflash2") {
    const requestedType = input.mode;
    const supported =
      !caps ||
      (caps.supportsSpecType !== false &&
        (requestedType === "draft-dflash2"
          ? caps.supportsDflash2 === true || caps.supportsDflash === true
          : caps.supportsDflash === true));
    if (!supported) {
      return {
        activeMode: "none",
        specTypeString: "none",
        cliArgs: [],
        reason: `${requestedType} (--spec-type ${requestedType}) is not advertised by this llama-server binary.`,
      };
    }
    if (!isSafeDraftModelGgufPath(rawDraftPath)) {
      return {
        activeMode: "none",
        specTypeString: "none",
        cliArgs: [],
        reason:
          "DFlash speculative decoding rejected invalid draftModelPath (must be an absolute .gguf path without leading '-' or control characters).",
      };
    }
    const effectiveType =
      requestedType === "draft-dflash2" && caps && caps.supportsDflash2 !== true && caps.supportsDflash === true
        ? "draft-dflash"
        : requestedType;
    const args = ["--spec-type", effectiveType, "-md", rawDraftPath];
    appendOptionalDraftTuningArgs(args);
    const draftUbatch = resolveDflashDraftUbatchSize({
      specType: effectiveType,
      draftTokens: nMax,
      parallelSlots: input.parallelSlots,
      capabilities: caps,
    });
    if (draftUbatch !== null) args.push("--spec-draft-n-ubatch", String(draftUbatch));
    return {
      activeMode: effectiveType,
      specTypeString: effectiveType,
      draftUbatchSize: draftUbatch,
      cliArgs: args,
      reason: `DFlash block-diffusion speculative decoding enabled (--spec-type ${effectiveType}, n_max=${nMax}).`,
    };
  }

  if (input.mode === "mtp" || input.mode === "draft-mtp,ngram-mod") {
    if (caps && (caps.supportsSpecType === false || caps.supportsMtp === false)) {
      return {
        activeMode: "none",
        specTypeString: "none",
        cliArgs: [],
        reason: "Native MTP (--spec-type draft-mtp) is not advertised by this llama-server binary.",
      };
    }
    const wantChain =
      input.mode === "draft-mtp,ngram-mod" && (!caps || caps.supportsNgramMod !== false);
    const specValue = wantChain ? "draft-mtp,ngram-mod" : "draft-mtp";
    const draftKv = input.mtpDraftKvPrecision ?? "f16";
    const args = ["--spec-type", specValue];
    if (isSafeDraftModelGgufPath(rawDraftPath) && (!caps || caps.supportsSpecDraftModel !== false)) {
      args.push("-md", rawDraftPath);
      if (draftNgl !== null && (!caps || caps.supportsSpecDraftNgl === true)) {
        args.push("-ngld", draftNgl);
      }
    }
    if (!caps || caps.supportsSpecDraftNMax !== false) {
      args.push("--spec-draft-n-max", String(nMax));
    }
    if (nMin !== null && (!caps || caps.supportsSpecDraftNMin === true)) {
      args.push("--spec-draft-n-min", String(nMin));
    }
    if (draftSampling !== null && caps?.supportsSpecDraftSampling === true) {
      args.push("--spec-draft-sampling", draftSampling);
    }
    if (input.allowParallelSlots !== true) {
      args.push("-np", "1");
    }
    args.push("--cache-type-k-draft", draftKv, "--cache-type-v-draft", draftKv);
    return {
      activeMode: wantChain ? "draft-mtp,ngram-mod" : "mtp",
      specTypeString: specValue,
      cliArgs: args,
      reason: `Native MTP speculative decoding enabled (--spec-type ${specValue}, n_max=${nMax}, draftKv=${draftKv}).`,
    };
  }

  if (!isSafeDraftModelGgufPath(rawDraftPath)) {
    return {
      activeMode: "none",
      specTypeString: "none",
      cliArgs: [],
      reason:
        "External draft speculative decoding rejected invalid draftModelPath (must be an absolute .gguf path without leading '-' or control characters).",
    };
  }
  const useDraftSimple =
    input.mode === "draft-simple" && (!caps || (caps.supportsSpecType !== false && caps.supportsDraftSimple !== false));
  const args = useDraftSimple
    ? ["--spec-type", "draft-simple", "--spec-draft-model", rawDraftPath]
    : ["-md", rawDraftPath];
  appendOptionalDraftTuningArgs(args);
  return {
    activeMode: useDraftSimple ? "draft-simple" : "external_draft",
    specTypeString: useDraftSimple ? "draft-simple" : "external_draft",
    cliArgs: args,
    reason: useDraftSimple
      ? `Draft-model speculative decoding enabled (--spec-type draft-simple, n_max=${nMax}).`
      : `External draft model speculative decoding enabled (-md, n_max=${nMax}).`,
  };
}

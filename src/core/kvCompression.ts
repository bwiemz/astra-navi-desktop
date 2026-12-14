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

export type SpeculativeDecodingMode = "none" | "mtp" | "eagle3" | "external_draft";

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
  /** True when `--spec-draft-n-max` (current upstream flag; `--draft-max` was removed) is advertised. */
  supportsSpecDraftNMax: boolean;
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
  draftModelPath?: string | null;
  capabilities?: Partial<KvAndSpeculativeCapabilities> | null;
  mtpDraftKvPrecision?: "f16" | "q8_0";
}

export interface SpeculativeDecodingArgsResult {
  activeMode: SpeculativeDecodingMode;
  cliArgs: string[];
  reason: string;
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
  const supportsSpecDraftNMax = hasCliHelpFlag(helpText, "--spec-draft-n-max");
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
    supportsSpecDraftNMax,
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

function isSafeDraftModelGgufPath(rawPath: string | null): rawPath is string {
  if (!rawPath) return false;
  if (rawPath.startsWith("-")) return false;
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const absolute = isAbsolute(rawPath) || /^[a-zA-Z]:[\\/]/.test(rawPath);
  if (!absolute) return false;
  if (!/\.gguf$/i.test(rawPath)) return false;
  return true;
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
  const nMax = Math.min(8, Math.max(1, Math.trunc(input.draftTokens ?? 3)));
  const rawDraftPath = input.draftModelPath?.trim() || null;

  if (input.mode === "none") {
    return { activeMode: "none", cliArgs: [], reason: "Speculative decoding disabled." };
  }

  if (input.mode === "eagle3") {
    if (caps && caps.supportsEagle3 !== true) {
      return {
        activeMode: "none",
        cliArgs: [],
        reason: "EAGLE-3 (--spec-type draft-eagle3) is not advertised by this llama-server binary.",
      };
    }
    if (!isSafeDraftModelGgufPath(rawDraftPath)) {
      return {
        activeMode: "none",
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
      cliArgs: args,
      reason: `EAGLE-3 speculative decoding enabled (--spec-type draft-eagle3, n_max=${nMax}).`,
    };
  }

  if (input.mode === "mtp") {
    if (caps && (caps.supportsSpecType === false || caps.supportsMtp === false)) {
      return {
        activeMode: "none",
        cliArgs: [],
        reason: "Native MTP (--spec-type draft-mtp) is not advertised by this llama-server binary.",
      };
    }
    const draftKv = input.mtpDraftKvPrecision ?? "f16";
    const args = ["--spec-type", "draft-mtp"];
    if (!caps || caps.supportsSpecDraftNMax !== false) {
      args.push("--spec-draft-n-max", String(nMax));
    }
    args.push("-np", "1", "--cache-type-k-draft", draftKv, "--cache-type-v-draft", draftKv);
    return {
      activeMode: "mtp",
      cliArgs: args,
      reason: `Native MTP speculative decoding enabled (--spec-type draft-mtp, n_max=${nMax}, draftKv=${draftKv}).`,
    };
  }

  if (!isSafeDraftModelGgufPath(rawDraftPath)) {
    return {
      activeMode: "none",
      cliArgs: [],
      reason:
        "External draft speculative decoding rejected invalid draftModelPath (must be an absolute .gguf path without leading '-' or control characters).",
    };
  }
  const args = ["-md", rawDraftPath];
  if (!caps || caps.supportsSpecDraftNMax !== false) {
    args.push("--spec-draft-n-max", String(nMax));
  }
  return {
    activeMode: "external_draft",
    cliArgs: args,
    reason: `External draft model speculative decoding enabled (-md, n_max=${nMax}).`,
  };
}

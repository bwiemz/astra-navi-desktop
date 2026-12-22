import type { VramBudgetTierId } from "../resourceGovernor.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import { OMNI_AUDIO_MAX_DURATION_SEC } from "./audioValidation.ts";
import type {
  OmniTalkerPolicyDecision,
  OmniTalkerPolicyOptions,
  Qwen3OmniThinkerProfile,
  RejectedOmniModelEntry,
  VllmOmniEnterpriseEvaluation,
  VllmOmniEnterpriseProfile,
  VllmOmniEnterpriseSelectionOptions,
} from "./types.ts";

/**
 * Explicitly rejected omni/S2S models per `VO-8a` license & architecture gates:
 * - Non-commercial / restricted licenses: `Qwen2.5-Omni-3B`, `Gemma 3n`, `MiniCPM-o`
 * - Pure speech-to-speech monoliths: `Moshi`, `PersonaPlex` (break text-verifiable tool/grant auditability)
 */
export const REJECTED_OMNI_AUDIO_MODELS: readonly RejectedOmniModelEntry[] = Object.freeze([
  {
    id: "qwen2.5-omni-3b",
    category: "non-commercial",
    patterns: [/qwen\s*2\.?5[-_\s]*omni/i],
    reason:
      "Rejected: Qwen2.5-Omni-3B carries a non-commercial research license and is excluded from MIT/Apache-2.0 distribution.",
  },
  {
    id: "gemma-3n",
    category: "non-commercial",
    patterns: [/gemma[-_\s]*3n\b/i],
    reason:
      "Rejected: Gemma 3n uses restricted Gemma Terms of Use rather than Apache-2.0; use Apache-2.0 Gemma 4 E4B instead.",
  },
  {
    id: "minicpm-o",
    category: "non-commercial",
    patterns: [/minicpm[-_\s]*o\b/i],
    reason:
      "Rejected: MiniCPM-o carries non-commercial/commercial-registration restrictions and is excluded.",
  },
  {
    id: "moshi",
    category: "pure-s2s-monolith",
    patterns: [/\bmoshi\b/i],
    reason:
      "Rejected: Moshi is a pure speech-to-speech monolith without a text-verifiable WhisperInject / tool-permission audit boundary.",
  },
  {
    id: "personaplex",
    category: "pure-s2s-monolith",
    patterns: [/persona[-_\s]*plex/i],
    reason:
      "Rejected: PersonaPlex is a pure speech-to-speech monolith without a text-verifiable WhisperInject / tool-permission audit boundary.",
  },
]);

/**
 * Approved Apache-2.0 flagship Thinker profile (`VO-8b`):
 * **Qwen3-Omni-30B-A3B-Thinker** (`12.5 Hz AuT`, decoupled TTS so GBNF tools, OWASP MCP10,
 * encrypted memory, and streaming visemes remain 100% intact).
 *
 * - `24 GB` VRAM: allowed ONLY with `--n-cpu-moe` (`6..8`) AND `>= 32 GB` host RAM AND 0-VRAM CPU TTS.
 * - `32 GB` VRAM: allowed full-GPU (`--n-cpu-moe 0`) simultaneously with `Qwen3-TTS-0.6B`.
 * - `<= 16 GB` VRAM or `< 32 GB` host RAM: strictly rejected with actionable reason.
 */
export const QWEN3_OMNI_30B_A3B_THINKER_PROFILE: Qwen3OmniThinkerProfile = Object.freeze({
  id: "qwen3-omni-30b-a3b-thinker",
  name: "Qwen3-Omni-30B-A3B-Thinker (Flagship Decoupled Omni)",
  modelRepo: "Qwen/Qwen3-Omni-30B-A3B-Instruct",
  family: "Qwen3-Omni",
  license: "Apache-2.0",
  commercialAllowed: true,
  optInOnly: true,
  defaultEnabled: false,
  architecture: "thinker-decoupled-tts",
  audioEncoder: "12.5Hz-AuT",
  audioFrameRateHz: 12.5,
  decoupledTtsRequired: true,
  talkerAudioTokenModeAllowed: false,
  preservesGbnfTools: true,
  preservesMcp10: true,
  preservesEncryptedMemory: true,
  preservesVisemes: true,
  whisperInjectDefenseRequired: true,
  singleProcessSwapIn: true,
  coLoadWith9bAllowed: false,
  minVramGb: 24,
  fullGpuVramGb: 32,
  minHostRamGb: 32,
  vram24GbCpuMoeMin: 6,
  vram24GbCpuMoeMax: 8,
  vram24GbDefaultCpuMoe: 7,
  vram24GbAllowCoLoadedGpuTts: false,
  vram32GbCpuMoe: 0,
  vram32GbAllowCoLoadedGpuTts: true,
  vram32GbCompatibleGpuTtsModel: "qwen3-tts-12hz-0.6b",
  maxAudioDurationSec: OMNI_AUDIO_MAX_DURATION_SEC,
  supportedInputModalities: ["text", "image", "audio"] as const,
  supportedAudioFormats: ["wav", "pcm16le", "opus"] as const,
  notes:
    "Apache-2.0 12.5 Hz AuT Thinker with decoupled TTS (preserves GBNF tools, OWASP MCP10, encrypted memory & visemes). Requires >= 32 GB host RAM; 24 GB VRAM requires --n-cpu-moe 6..8 + 0-VRAM CPU TTS; 32 GB VRAM runs full-GPU (--n-cpu-moe 0) alongside Qwen3-TTS-0.6B.",
});

/**
 * BYO Enterprise pinned-mTLS LAN profile (`VO-8b`):
 * **vLLM-Omni Enterprise** (`48–192 GB+` private LAN workstation/server).
 * Full Thinker+Talker audio-token mode is permitted ONLY on this Enterprise pinned-mTLS LAN tier;
 * Talker audio-token mode is structurally BANNED on all `<= 32 GB` consumer tiers.
 */
export const VLLM_OMNI_ENTERPRISE_PROFILE: VllmOmniEnterpriseProfile = Object.freeze({
  id: "vllm-omni-enterprise",
  name: "vLLM-Omni (BYO Enterprise Pinned-mTLS LAN)",
  engine: "vllm-omni",
  license: "Apache-2.0",
  commercialAllowed: true,
  managed: false,
  optInOnly: true,
  defaultEnabled: false,
  transport: "byo-pinned-mtls-lan",
  requiresHttps: true,
  requiresPinnedCertSha256: true,
  requiresMutualTls: true,
  privateLanOnly: true,
  publicInternetAllowed: false,
  minVramGb: 48,
  maxDocumentedVramGb: 192,
  vramTierLabel: "48–192 GB+",
  architecture: "enterprise-thinker-talker",
  thinkerSupported: true,
  talkerAudioTokenModeAllowed: true,
  talkerBannedMaxConsumerVramGb: 32,
  whisperInjectDefenseRequired: true,
  maxAudioDurationSec: OMNI_AUDIO_MAX_DURATION_SEC,
  supportedInputModalities: ["text", "image", "audio"] as const,
  supportedAudioFormats: ["wav", "pcm16le", "opus"] as const,
  notes:
    "BYO Enterprise vLLM-Omni over HTTPS pinned-mTLS private LAN (48–192 GB+ VRAM). Full Thinker+Talker permitted ONLY on Enterprise pinned-mTLS LAN; Talker audio-token mode is strictly banned on all <= 32 GB consumer tiers.",
});

const CONSUMER_VRAM_TIERS: ReadonlySet<VramBudgetTierId> = new Set([
  "8gb",
  "12gb",
  "16gb",
  "24gb",
  "32gb",
]);

function normalizeOmniPinSha256(raw: string | undefined): string {
  return (raw ?? "").replace(/[^0-9a-fA-F]/g, "").toLowerCase();
}

export function matchRejectedOmniModel(modelId: string): RejectedOmniModelEntry | null {
  const normalized = modelId.trim();
  if (!normalized) return null;
  for (const rejected of REJECTED_OMNI_AUDIO_MODELS) {
    if (rejected.patterns.some((re) => re.test(normalized))) {
      return rejected;
    }
  }
  return null;
}

/**
 * Structural gate enforcing the `VO-8b` Talker audio-token ban:
 * Talker audio-token mode is BANNED on ALL `<= 32 GB` consumer tiers (`8gb`, `12gb`, `16gb`,
 * `24gb`, `32gb`), local runtime, and cloud routes; it is permitted ONLY on BYO Enterprise
 * pinned-mTLS LAN (`48–192 GB+` VRAM).
 */
export function evaluateOmniTalkerAudioTokenPolicy(
  options: OmniTalkerPolicyOptions,
): OmniTalkerPolicyDecision {
  const isConsumerTier =
    (options.vramTier !== undefined && CONSUMER_VRAM_TIERS.has(options.vramTier)) ||
    !Number.isFinite(options.totalVramGb) ||
    options.totalVramGb <= VLLM_OMNI_ENTERPRISE_PROFILE.talkerBannedMaxConsumerVramGb;

  if (isConsumerTier) {
    return {
      allowed: false,
      code: "talker-banned-consumer-tier",
      reason:
        "Talker audio-token mode is structurally BANNED on all <= 32 GB consumer tiers to keep GBNF tools, OWASP MCP10, encrypted memory, and streaming visemes 100% intact. Use decoupled Thinker + TTS locally, or BYO Enterprise vLLM-Omni on pinned-mTLS LAN (48–192 GB+).",
    };
  }

  if (
    options.transport !== "byo-pinned-mtls-lan" ||
    options.pinnedMtlsVerified !== true ||
    options.totalVramGb < VLLM_OMNI_ENTERPRISE_PROFILE.minVramGb
  ) {
    return {
      allowed: false,
      code: "enterprise-lan-mtls-required",
      reason: `Full Thinker+Talker mode is permitted ONLY on BYO Enterprise pinned-mTLS LAN with >= ${VLLM_OMNI_ENTERPRISE_PROFILE.minVramGb} GB VRAM (48–192 GB+ tier).`,
    };
  }

  return {
    allowed: true,
    code: "approved-enterprise-lan-talker",
    reason: `Approved full Thinker+Talker audio-token mode on BYO Enterprise pinned-mTLS LAN (${options.totalVramGb.toFixed(1)} GB VRAM).`,
  };
}

export function classifyVramGbForOmni(vramGb: number): VramBudgetTierId {
  if (!Number.isFinite(vramGb) || vramGb < 10) return "8gb";
  if (vramGb < 14) return "12gb";
  if (vramGb < 22) return "16gb";
  if (vramGb < 30) return "24gb";
  if (vramGb < 48) return "32gb";
  return "enterprise";
}

/**
 * Evaluates BYO Enterprise **vLLM-Omni** pinned-mTLS LAN (`48–192 GB+`) eligibility (`VO-8b`):
 * - Enforces all existing non-commercial & pure-S2S bans (`Qwen2.5-Omni-3B`, `Gemma 3n`,
 *   `MiniCPM-o`, `Moshi`, `PersonaPlex`).
 * - Strictly bans Talker audio-token mode on all `<= 32 GB` consumer tiers.
 * - Requires Enterprise `>= 48 GB` VRAM (`48–192 GB+`), HTTPS-only private LAN host (refuses
 *   public internet / cloud metadata / embedded credentials), 64-hex SHA-256 certificate pin,
 *   and configured mTLS client credentials.
 */
export function evaluateVllmOmniEnterpriseSelection(
  options: VllmOmniEnterpriseSelectionOptions,
): VllmOmniEnterpriseEvaluation {
  const normalizedPin = normalizeOmniPinSha256(options.pinnedCertSha256);

  if (options.servedModelId) {
    const rejected = matchRejectedOmniModel(options.servedModelId);
    if (rejected) {
      return {
        allowed: false,
        code:
          rejected.category === "non-commercial"
            ? "rejected-non-commercial"
            : "rejected-s2s-monolith",
        profile: null,
        talkerAllowed: false,
        host: null,
        pinnedCertSha256: normalizedPin,
        reason: rejected.reason,
      };
    }
  }

  if (options.userOptIn !== true) {
    return {
      allowed: false,
      code: "opt-in-required",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: null,
      pinnedCertSha256: normalizedPin,
      reason: "BYO Enterprise vLLM-Omni is strictly opt-in and off by default.",
    };
  }

  const consumerTier =
    (options.vramTier !== undefined && CONSUMER_VRAM_TIERS.has(options.vramTier)) ||
    !Number.isFinite(options.enterpriseVramGb) ||
    options.enterpriseVramGb <= VLLM_OMNI_ENTERPRISE_PROFILE.talkerBannedMaxConsumerVramGb;

  if (options.enableTalkerAudioTokens === true && consumerTier) {
    return {
      allowed: false,
      code: "talker-banned-consumer-tier",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: null,
      pinnedCertSha256: normalizedPin,
      reason:
        "Talker audio-token mode is structurally BANNED on all <= 32 GB consumer tiers; full Thinker+Talker is permitted ONLY on BYO Enterprise pinned-mTLS LAN (48–192 GB+ VRAM).",
    };
  }

  if (
    (options.vramTier !== undefined && options.vramTier !== "enterprise") ||
    !Number.isFinite(options.enterpriseVramGb) ||
    options.enterpriseVramGb < VLLM_OMNI_ENTERPRISE_PROFILE.minVramGb
  ) {
    const vramLabel = Number.isFinite(options.enterpriseVramGb)
      ? options.enterpriseVramGb.toFixed(1)
      : "0";
    return {
      allowed: false,
      code: "enterprise-vram-required",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: null,
      pinnedCertSha256: normalizedPin,
      reason: `BYO Enterprise vLLM-Omni requires Enterprise LAN VRAM >= ${VLLM_OMNI_ENTERPRISE_PROFILE.minVramGb} GB (48–192 GB+ tier; detected ${vramLabel} GB).`,
    };
  }

  const rawUrl = typeof options.endpointUrl === "string" ? options.endpointUrl.trim() : "";
  if (!rawUrl) {
    return {
      allowed: false,
      code: "invalid-endpoint",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: null,
      pinnedCertSha256: normalizedPin,
      reason: "BYO Enterprise vLLM-Omni endpoint URL is required.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      allowed: false,
      code: "invalid-endpoint",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: null,
      pinnedCertSha256: normalizedPin,
      reason: "BYO Enterprise vLLM-Omni endpoint URL is invalid.",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      allowed: false,
      code: "invalid-endpoint",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: parsed.hostname || null,
      pinnedCertSha256: normalizedPin,
      reason: "BYO Enterprise vLLM-Omni endpoint URL must not embed credentials.",
    };
  }

  if (parsed.protocol !== "https:") {
    return {
      allowed: false,
      code: "https-required",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: parsed.hostname || null,
      pinnedCertSha256: normalizedPin,
      reason: `BYO Enterprise vLLM-Omni requires HTTPS with pinned mTLS (refused "${parsed.protocol}").`,
    };
  }

  if (!isPrivateLanHost(parsed.hostname)) {
    return {
      allowed: false,
      code: "private-lan-required",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: parsed.hostname || null,
      pinnedCertSha256: normalizedPin,
      reason: `Refused non-LAN vLLM-Omni host "${parsed.hostname}": BYO Enterprise vLLM-Omni is restricted to private LAN pinned-mTLS endpoints only (public internet and metadata hosts are blocked).`,
    };
  }

  if (!/^[0-9a-f]{64}$/.test(normalizedPin)) {
    return {
      allowed: false,
      code: "mtls-pin-required",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: parsed.hostname,
      pinnedCertSha256: normalizedPin,
      reason:
        "BYO Enterprise vLLM-Omni requires a valid 64-hex DER SHA-256 server certificate pin for pinned mTLS.",
    };
  }

  if (options.mtlsClientCertConfigured !== true) {
    return {
      allowed: false,
      code: "mtls-client-cert-required",
      profile: VLLM_OMNI_ENTERPRISE_PROFILE,
      talkerAllowed: false,
      host: parsed.hostname,
      pinnedCertSha256: normalizedPin,
      reason:
        "BYO Enterprise vLLM-Omni requires mutual TLS (mTLS) client certificate credentials to be configured.",
    };
  }

  const talkerAllowed = options.enableTalkerAudioTokens === true;
  return {
    allowed: true,
    code: talkerAllowed ? "approved-enterprise-thinker-talker" : "approved-enterprise-thinker",
    profile: VLLM_OMNI_ENTERPRISE_PROFILE,
    talkerAllowed,
    host: parsed.hostname,
    pinnedCertSha256: normalizedPin,
    reason: talkerAllowed
      ? `Approved BYO Enterprise vLLM-Omni pinned-mTLS LAN (${parsed.hostname}, ${options.enterpriseVramGb.toFixed(1)} GB VRAM) with full Thinker+Talker mode.`
      : `Approved BYO Enterprise vLLM-Omni pinned-mTLS LAN (${parsed.hostname}, ${options.enterpriseVramGb.toFixed(1)} GB VRAM) in Thinker mode.`,
  };
}

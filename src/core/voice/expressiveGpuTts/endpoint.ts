import {
  DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG,
  type ExpressiveGpuTtsConfig,
} from "../../../shared/nativeVoiceIpc.ts";
import type { LanguageCode } from "../../languages.ts";
import { isStrictLoopbackHost } from "../../listenerSecurity.ts";
import { GIB, type ResourceGovernor } from "../../resourceGovernor.ts";
import { isPrivateLanHost } from "../../workerMesh.ts";
import type { ProsodyHints } from "../backend.ts";
import { UNSAFE_PATH_CHARS_RE } from "./errors.ts";
import type {
  EndpointValidationResult,
  ExpressiveGpuEligibility,
  StreamingTtsProfile,
  StreamingTtsProfileId,
  StreamingTtsTierSelectionOptions,
  StreamingTtsTierSelectionResult,
} from "./types.ts";

export function validateRelativeEndpointPath(
  baseUrl: URL,
  rawPath: string | undefined,
): { ok: true; url?: URL } | { ok: false; error: string } {
  if (rawPath === undefined) return { ok: true };
  const trimmed = rawPath.trim();
  if (!trimmed) return { ok: true };
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || UNSAFE_PATH_CHARS_RE.test(trimmed)) {
    return {
      ok: false,
      error: "Expressive GPU TTS endpointPath must be a relative path starting with '/'.",
    };
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch {
    return {
      ok: false,
      error: "Expressive GPU TTS endpointPath is invalid.",
    };
  }
  if (resolved.origin !== baseUrl.origin || resolved.username || resolved.password) {
    return {
      ok: false,
      error: "Expressive GPU TTS endpointPath must not override endpoint origin.",
    };
  }
  return { ok: true, url: resolved };
}

export function normalizeSha256Pin(raw: string | undefined): string {
  return (raw ?? "").replace(/[^0-9a-fA-F]/g, "").toLowerCase();
}

export function validateExpressiveGpuTtsEndpoint(
  config: Pick<ExpressiveGpuTtsConfig, "mode" | "endpointUrl" | "pinnedCertSha256"> & {
    engine?: ExpressiveGpuTtsConfig["engine"];
    endpointPath?: string;
    hasLocalGpuBackend?: boolean;
  },
): EndpointValidationResult {
  const rawUrl = config.endpointUrl.trim();
  const normalizedPin = normalizeSha256Pin(config.pinnedCertSha256);

  if (config.mode === "off") {
    return {
      ok: false,
      host: null,
      scope: "none",
      pinnedSha256: normalizedPin,
      reason: "disabled",
    };
  }
  if (
    config.mode === "local-gpu" &&
    config.hasLocalGpuBackend === true &&
    (config.engine === undefined || config.engine === "qwen3-tts") &&
    (rawUrl === "" || rawUrl === "local-cached")
  ) {
    return {
      ok: true,
      host: "local-cached",
      scope: "loopback",
      pinnedSha256: normalizedPin,
      reason: "none",
    };
  }
  if (!rawUrl) {
    return {
      ok: false,
      host: null,
      scope: "none",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: "Expressive GPU TTS endpoint URL is empty.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      host: null,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: "Expressive GPU TTS endpoint URL is invalid.",
    };
  }

  if (parsed.username || parsed.password) {
    return {
      ok: false,
      host: parsed.hostname || null,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: "Expressive GPU TTS endpoint URL must not embed credentials.",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      ok: false,
      host: parsed.hostname || null,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: `Unsupported Expressive GPU TTS URL scheme "${parsed.protocol}".`,
    };
  }

  const host = parsed.hostname;
  const loopback = isStrictLoopbackHost(host);
  const privateLan = isPrivateLanHost(host);

  const pathCheck = validateRelativeEndpointPath(parsed, config.endpointPath);
  if (!pathCheck.ok) {
    return {
      ok: false,
      host,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: pathCheck.error,
    };
  }

  if (config.mode === "local-gpu") {
    if (!loopback) {
      return {
        ok: false,
        host,
        scope: "rejected",
        pinnedSha256: normalizedPin,
        reason: "host-rejected",
        error: `Local GPU TTS mode permits loopback hosts only; refused "${host}".`,
      };
    }
    if (parsed.protocol === "https:" && normalizedPin.length > 0 && normalizedPin.length !== 64) {
      return {
        ok: false,
        host,
        scope: "loopback",
        pinnedSha256: normalizedPin,
        reason: "pin-required",
        error: "Expressive GPU TTS SHA-256 certificate pin must be 64 hex characters.",
      };
    }
    return {
      ok: true,
      url: parsed,
      host,
      scope: "loopback",
      pinnedSha256: normalizedPin,
      reason: "none",
    };
  }

  // `mode === "lan-pinned"`
  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      host,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: "LAN Expressive GPU TTS requires HTTPS with a pinned SHA-256 certificate.",
    };
  }

  if (!privateLan) {
    return {
      ok: false,
      host,
      scope: "rejected",
      pinnedSha256: normalizedPin,
      reason: "host-rejected",
      error: `Refused non-LAN Expressive GPU TTS host "${host}"; public internet and link-local/metadata hosts are blocked.`,
    };
  }

  if (normalizedPin.length !== 64) {
    return {
      ok: false,
      host,
      scope: loopback ? "loopback" : "private-lan",
      pinnedSha256: normalizedPin,
      reason: "pin-required",
      error:
        "LAN Expressive GPU TTS requires a 64-hex SHA-256 DER certificate pin (fail-closed before transmitting text).",
    };
  }

  return {
    ok: true,
    url: parsed,
    host,
    scope: loopback ? "loopback" : "private-lan",
    pinnedSha256: normalizedPin,
    reason: "none",
  };
}

export function evaluateExpressiveGpuEligibilityImpl(
  params: {
    config: ExpressiveGpuTtsConfig;
    resourceGovernor?: ResourceGovernor;
    freeVramBytes?: number | null;
    gameModeActive?: boolean;
    offline?: boolean;
    handsOff?: boolean;
    coResidentBrainParamsB?: number;
    hasLocalGpuBackend?: boolean;
  },
  deps: {
    profiles: Readonly<Record<StreamingTtsProfileId, StreamingTtsProfile>>;
    resolveProfile: (engine?: string, model?: string) => StreamingTtsProfileId;
    selectTier: (options?: StreamingTtsTierSelectionOptions) => StreamingTtsTierSelectionResult;
  },
): ExpressiveGpuEligibility {
  const { config, resourceGovernor } = params;
  const endpoint = validateExpressiveGpuTtsEndpoint({
    ...config,
    hasLocalGpuBackend: params.hasLocalGpuBackend,
  });
  const rec = resourceGovernor ? resourceGovernor.recommendProfile() : null;
  const vramTier = rec?.tier ?? null;

  if (!config.enabled || config.mode === "off") {
    return {
      eligible: false,
      reason: "disabled",
      detail: "Expressive GPU TTS is off (default); using local Kokoro-82M ONNX.",
      vramTier,
      endpoint,
    };
  }

  if (params.handsOff) {
    return {
      eligible: false,
      reason: "disabled",
      detail: "Hands-Off active: yielding expressive GPU TTS to local CPU Kokoro-82M ONNX.",
      vramTier,
      endpoint,
    };
  }

  if (!config.userConsented) {
    return {
      eligible: false,
      reason: "consent-required",
      detail: "Expressive GPU TTS requires explicit R-2 user consent before use.",
      vramTier,
      endpoint,
    };
  }

  const localCachedMode =
    config.mode === "local-gpu" &&
    params.hasLocalGpuBackend === true &&
    endpoint.ok &&
    endpoint.host === "local-cached";

  if (!endpoint.ok || (!endpoint.url && !localCachedMode)) {
    return {
      eligible: false,
      reason: endpoint.reason,
      detail: endpoint.error ?? "Expressive GPU TTS endpoint rejected.",
      vramTier,
      endpoint,
    };
  }

  if (params.gameModeActive) {
    return {
      eligible: false,
      reason: "game-mode",
      detail: "Game Mode active: yielding expressive GPU TTS to CPU Kokoro-82M ONNX.",
      vramTier,
      endpoint,
    };
  }

  if (config.mode === "lan-pinned" && params.offline) {
    return {
      eligible: false,
      reason: "offline-or-unreachable",
      detail: "Device is offline: skipping LAN expressive GPU TTS and falling back to local ONNX.",
      vramTier,
      endpoint,
    };
  }

  if (config.mode === "local-gpu") {
    const minVramGb = Math.max(8, config.minVramGb || 16);
    if (rec && !config.allowBelow16GbOverride) {
      if (!rec.allowGpuTts || rec.profile.nominalVramGb < minVramGb) {
        return {
          eligible: false,
          reason: "vram-tier-below-16gb",
          detail: `Detected VRAM tier "${rec.tier}" (${rec.profile.nominalVramGb} GB) is below the ${minVramGb} GB local GPU TTS threshold; using CPU Kokoro-82M ONNX.`,
          vramTier,
          endpoint,
        };
      }
    }

    const requestedProfile = deps.resolveProfile(String(config.engine), config.model);
    const minFreeGbRequired =
      requestedProfile === "chatterbox-turbo"
        ? Math.max(config.minFreeVramGb, deps.profiles["chatterbox-turbo"].minFreeVramGb)
        : config.minFreeVramGb;
    const minFreeVramBytes = Math.max(0, minFreeGbRequired) * GIB;
    const liveFree =
      params.freeVramBytes !== undefined && params.freeVramBytes !== null
        ? params.freeVramBytes
        : rec && rec.freeVramBytes > 0
          ? rec.freeVramBytes
          : null;
    if (
      !config.allowBelow16GbOverride &&
      requestedProfile !== "kokoro-82m" &&
      rec
    ) {
      const tierCheck = deps.selectTier({
        requestedProfile,
        userOptIn: config.userConsented,
        totalVramGb: rec.profile.nominalVramGb,
        freeVramGb: liveFree !== null ? liveFree / GIB : null,
        coResidentBrainParamsB: params.coResidentBrainParamsB,
        transport: "local",
        gameModeActive: params.gameModeActive,
        handsOff: params.handsOff,
      });
      if (tierCheck.fellBackToCpu) {
        return {
          eligible: false,
          reason:
            tierCheck.fallbackReason === "insufficient-free-vram"
              ? "insufficient-free-vram"
              : "vram-tier-below-16gb",
          detail: tierCheck.reason,
          vramTier,
          endpoint,
        };
      }
    }
    if (
      !config.allowBelow16GbOverride &&
      minFreeVramBytes > 0 &&
      liveFree !== null &&
      liveFree < minFreeVramBytes
    ) {
      return {
        eligible: false,
        reason: "insufficient-free-vram",
        detail: `Free GPU VRAM (${(liveFree / GIB).toFixed(2)} GiB) is below required ${minFreeGbRequired.toFixed(1)} GiB headroom; using CPU Kokoro-82M ONNX.`,
        vramTier,
        endpoint,
      };
    }
  }

  return {
    eligible: true,
    reason: "none",
    detail:
      config.mode === "lan-pinned"
        ? `Pinned LAN HTTPS expressive GPU TTS ready (${endpoint.host}).`
        : `Local >= ${config.minVramGb} GB VRAM expressive GPU TTS ready.`,
    vramTier,
    endpoint,
  };
}

export function mergeExpressiveConfig(raw?: Partial<ExpressiveGpuTtsConfig>): ExpressiveGpuTtsConfig {
  return {
    ...DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG,
    ...raw,
    endpointUrl: (raw?.endpointUrl ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.endpointUrl).trim(),
    model: (raw?.model ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.model).trim() || "qwen3-tts-0.6b",
    voice: (raw?.voice ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.voice).trim() || "astra",
    pinnedCertSha256: normalizeSha256Pin(raw?.pinnedCertSha256),
    sampleRate: Math.max(
      8_000,
      Math.min(48_000, Math.round(raw?.sampleRate ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.sampleRate)),
    ),
    timeoutMs: Math.max(
      500,
      Math.min(60_000, Math.round(raw?.timeoutMs ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.timeoutMs)),
    ),
    minVramGb: Math.max(
      8,
      Math.round(raw?.minVramGb ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.minVramGb),
    ),
    minFreeVramGb: Math.max(
      0,
      raw?.minFreeVramGb ?? DEFAULT_EXPRESSIVE_GPU_TTS_CONFIG.minFreeVramGb,
    ),
  };
}

export function defaultSynthesisPath(engine: ExpressiveGpuTtsConfig["engine"]): string {
  return engine === "openai-audio-wav" ? "/v1/audio/speech" : "/v1/tts/stream";
}

export function buildSynthesisPayload(
  config: ExpressiveGpuTtsConfig,
  sentence: string,
  language: LanguageCode,
  activeProfile: StreamingTtsProfileId,
  safeSentence: string,
  prosody?: ProsodyHints,
): Record<string, unknown> {
  const speed =
    prosody?.speedScale !== undefined && Number.isFinite(prosody.speedScale)
      ? Number(Math.max(0.7, Math.min(1.4, prosody.speedScale)).toFixed(3))
      : 1.0;
  const resolvedSentence = safeSentence || sentence.trim();
  if (config.engine === "openai-audio-wav") {
    return {
      model: config.model,
      input: resolvedSentence,
      voice: config.voice,
      response_format: config.responseFormat === "wav" ? "wav" : "pcm",
      speed,
      language,
      ...(prosody?.styleInstruction ? { instructions: prosody.styleInstruction } : {}),
    };
  }
  return {
    model: config.model,
    engine: config.engine,
    text: resolvedSentence,
    language,
    speaker: config.voice,
    voice: config.voice,
    sample_rate: config.sampleRate,
    format: config.responseFormat,
    speed,
    ...(activeProfile === "chatterbox-turbo" ? { paralinguistic_tags: true } : {}),
    ...(prosody?.mood ? { mood: prosody.mood } : {}),
    ...(prosody?.styleInstruction ? { style_instruction: prosody.styleInstruction } : {}),
  };
}

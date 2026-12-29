import type {
  ExpressiveGpuTtsConfig,
  ExpressiveGpuTtsFallbackReason,
  ExpressiveGpuTtsStatus,
} from "../../../shared/nativeVoiceIpc.ts";
import type { LanguageCode } from "../../languages.ts";
import { withoutSecrets } from "../../secrets.ts";
import type {
  ProsodyHints,
  SpeechContext,
  SpokenAudio,
  SpokenAudioStreamChunk,
  VoiceBackend,
} from "../backend.ts";
import { extractExpressiveCues } from "../expressiveAudio.ts";
import { StreamingAudioChunkDecoder } from "./audioDecoder.ts";
import {
  buildSynthesisPayload,
  defaultSynthesisPath,
  validateRelativeEndpointPath,
} from "./endpoint.ts";
import {
  classifyNetworkError,
  ExpressiveGpuTtsError,
  SAFE_ENV_NAME_RE,
  scrubExpressiveText,
} from "./errors.ts";
import type { LightMeanwhile } from "./lightMeanwhile.ts";
import type {
  ExpressiveGpuEligibility,
  OpenStreamingRequestFn,
  StreamingTtsProfileId,
} from "./types.ts";

export interface ExpressiveSynthHooks {
  readonly fallbackBackend: VoiceBackend;
  readonly localGpuBackend: VoiceBackend | null;
  /** Lets the light voice speak while `localGpuBackend` loads. */
  readonly meanwhile: LightMeanwhile | null;
  readonly now: () => number;
  readonly openRequest: OpenStreamingRequestFn;
  readonly resolveProfile: (engine?: string, model?: string) => StreamingTtsProfileId;
  readonly stripTags: (text: string, profileId: StreamingTtsProfileId) => string;
  currentConfig(): ExpressiveGpuTtsConfig;
  evaluateAsync(): Promise<ExpressiveGpuEligibility>;
  resolveAuthToken(config: ExpressiveGpuTtsConfig): string | undefined;
  buildAuthHeaders(config: ExpressiveGpuTtsConfig): Record<string, string>;
  getLastLatencyMs(): number | null;
  setRuntimeFallback(
    value: { reason: ExpressiveGpuTtsFallbackReason; error: string | null } | null,
  ): void;
  recordStatus(params: {
    activeBackend: "expressive-gpu" | "onnx-fallback";
    fallbackReason: ExpressiveGpuTtsFallbackReason;
    lastError: string | null;
    lastLatencyMs: number | null;
    eligibility?: ExpressiveGpuEligibility;
  }): ExpressiveGpuTtsStatus;
}

export function resolveAuthTokenImpl(
  config: ExpressiveGpuTtsConfig,
  explicitAuthToken?: string,
): string | undefined {
  if (explicitAuthToken?.trim()) return explicitAuthToken.trim();
  if (config.authToken?.trim()) return config.authToken.trim();
  const envName = config.authTokenEnv?.trim();
  if (envName && SAFE_ENV_NAME_RE.test(envName)) {
    const fromEnv = process.env[envName]?.trim();
    if (fromEnv) return fromEnv;
  }
  return undefined;
}

export function mergeSpokenChunks(chunks: readonly SpokenAudio[], defaultSampleRate: number): SpokenAudio {
  if (chunks.length === 0) {
    return { samples: new Float32Array(0), sampleRate: defaultSampleRate };
  }
  const first = chunks[0];
  if (chunks.length === 1 && first) {
    return { samples: first.samples, sampleRate: first.sampleRate };
  }
  const sampleRate = first?.sampleRate ?? defaultSampleRate;
  const total = chunks.reduce((sum, c) => sum + c.samples.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c.samples, offset);
    offset += c.samples.length;
  }
  return { samples: merged, sampleRate };
}

export async function *streamFromFallbackImpl(
  fallbackBackend: VoiceBackend,
  stripTags: (text: string, profileId: StreamingTtsProfileId) => string,
  sentence: string,
  language: LanguageCode,
  prosody?: ProsodyHints,
  context?: SpeechContext,
): AsyncGenerator<SpokenAudioStreamChunk> {
  const fallbackText = stripTags(sentence, "kokoro-82m");
  if (!fallbackText) return;
  if (!fallbackBackend.supports(language)) {
    throw new ExpressiveGpuTtsError(
      "unsupported-language",
      `Fallback voice "${fallbackBackend.label}" does not support language "${language}".`,
    );
  }
  if (typeof fallbackBackend.synthesizeStream === "function") {
    let idx = 0;
    for await (const chunk of fallbackBackend.synthesizeStream(
      fallbackText,
      language,
      prosody,
      context,
    )) {
      yield {
        chunkIndex: chunk.chunkIndex ?? idx,
        text: chunk.text ?? fallbackText,
        partialPcm: chunk.partialPcm,
        samples: chunk.samples,
        sampleRate: chunk.sampleRate,
        cues: chunk.cues ?? extractExpressiveCues(chunk.samples, chunk.sampleRate),
      };
      idx += 1;
    }
    return;
  }
  const spoken = await fallbackBackend.synthesize(fallbackText, language);
  yield {
    chunkIndex: 0,
    text: fallbackText,
    samples: spoken.samples,
    sampleRate: spoken.sampleRate,
    cues: extractExpressiveCues(spoken.samples, spoken.sampleRate),
  };
}

export async function warmExpressiveGpuImpl(
  hooks: ExpressiveSynthHooks,
  options?: { primeInference?: boolean },
): Promise<void> {
  const eligibility = await hooks.evaluateAsync();
  const useLocalCached =
    eligibility.eligible &&
    !eligibility.endpoint.url &&
    eligibility.endpoint.host === "local-cached" &&
    hooks.localGpuBackend !== null;
  if (useLocalCached && hooks.localGpuBackend) {
    if (hooks.meanwhile?.canStandIn() && hooks.localGpuBackend.isLoaded?.() === false) {
      // Ready as soon as the light voice is: that one speaks until the other is loaded.
      hooks.meanwhile.load();
      await hooks.fallbackBackend.warm(options);
      return;
    }
    const started = hooks.now();
    try {
      await hooks.localGpuBackend.warm();
      hooks.setRuntimeFallback(null);
      hooks.recordStatus({
        activeBackend: "expressive-gpu",
        fallbackReason: "none",
        lastError: null,
        lastLatencyMs: Math.max(0, hooks.now() - started),
        eligibility,
      });
      return;
    } catch (error) {
      const message = withoutSecrets(error instanceof Error ? error.message : String(error));
      hooks.setRuntimeFallback({ reason: "offline-or-unreachable", error: message });
      hooks.recordStatus({
        activeBackend: "onnx-fallback",
        fallbackReason: "offline-or-unreachable",
        lastError: message,
        lastLatencyMs: null,
        eligibility,
      });
      await hooks.fallbackBackend.warm();
      return;
    }
  }
  if (!eligibility.eligible || !eligibility.endpoint.url) {
    hooks.recordStatus({
      activeBackend: "onnx-fallback",
      fallbackReason: eligibility.reason,
      lastError: eligibility.endpoint.error ? withoutSecrets(eligibility.endpoint.error) : null,
      lastLatencyMs: hooks.getLastLatencyMs(),
      eligibility,
    });
    await hooks.fallbackBackend.warm(options);
    return;
  }

  const cfg = hooks.currentConfig();
  const healthUrl = new URL("/health", eligibility.endpoint.url);
  const started = hooks.now();
  try {
    const res = await hooks.openRequest({
      url: healthUrl,
      method: "GET",
      headers: hooks.buildAuthHeaders(cfg),
      timeoutMs: Math.min(cfg.timeoutMs, 4_000),
      pinnedCertSha256:
        healthUrl.protocol === "https:" ? eligibility.endpoint.pinnedSha256 : undefined,
      caCertPem: cfg.caCertPem,
      requirePrivateLanRemote: cfg.mode === "lan-pinned",
    });
    // Drain health body quickly.
    for await (const _chunk of res.body) {
      void _chunk;
    }
    hooks.setRuntimeFallback(null);
    hooks.recordStatus({
      activeBackend: "expressive-gpu",
      fallbackReason: "none",
      lastError: null,
      lastLatencyMs: Math.max(0, hooks.now() - started),
      eligibility,
    });
  } catch (error) {
    const classified = classifyNetworkError(error);
    const token = hooks.resolveAuthToken(cfg);
    const scrubbed = scrubExpressiveText(classified.message, token);
    hooks.setRuntimeFallback({ reason: classified.reason, error: scrubbed });
    hooks.recordStatus({
      activeBackend: "onnx-fallback",
      fallbackReason: classified.reason,
      lastError: scrubbed,
      lastLatencyMs: null,
      eligibility,
    });
    await hooks.fallbackBackend.warm();
  }
}

export async function *synthesizeExpressiveStreamImpl(
  hooks: ExpressiveSynthHooks,
  sentence: string,
  language: LanguageCode,
  prosody?: ProsodyHints,
  context?: SpeechContext,
): AsyncGenerator<SpokenAudioStreamChunk> {
  const clean = sentence.trim();
  if (!clean) return;

  const eligibility = await hooks.evaluateAsync();
  const useLocalCached =
    eligibility.eligible &&
    !eligibility.endpoint.url &&
    eligibility.endpoint.host === "local-cached" &&
    hooks.localGpuBackend !== null;
  if (useLocalCached && hooks.localGpuBackend) {
    if (hooks.meanwhile?.speaks(language, clean)) {
      for await (const chunk of streamFromFallbackImpl(
        hooks.fallbackBackend,
        hooks.stripTags,
        clean,
        language,
        prosody,
        context,
      )) {
        hooks.meanwhile.noteSpoken(chunk.samples.length, chunk.sampleRate);
        yield chunk;
      }
      return;
    }
    const started = hooks.now();
    let yieldedLocal = 0;
    try {
      const cleanLocal = hooks.stripTags(clean, "qwen3-tts-0.6b") || clean;
      if (typeof hooks.localGpuBackend.synthesizeStream === "function") {
        for await (const chunk of hooks.localGpuBackend.synthesizeStream(cleanLocal, language, prosody, context)) {
          if (yieldedLocal === 0) {
            hooks.setRuntimeFallback(null);
            hooks.recordStatus({
              activeBackend: "expressive-gpu",
              fallbackReason: "none",
              lastError: null,
              lastLatencyMs: Math.max(0, hooks.now() - started),
              eligibility,
            });
          }
          yield {
            chunkIndex: chunk.chunkIndex ?? yieldedLocal,
            text: chunk.text ?? cleanLocal,
            partialPcm: chunk.partialPcm,
            samples: chunk.samples,
            sampleRate: chunk.sampleRate,
            cues: chunk.cues ?? extractExpressiveCues(chunk.samples, chunk.sampleRate),
          };
          yieldedLocal += 1;
        }
      } else {
        const spoken = await hooks.localGpuBackend.synthesize(cleanLocal, language);
        hooks.setRuntimeFallback(null);
        hooks.recordStatus({
          activeBackend: "expressive-gpu",
          fallbackReason: "none",
          lastError: null,
          lastLatencyMs: Math.max(0, hooks.now() - started),
          eligibility,
        });
        yield {
          chunkIndex: 0,
          text: cleanLocal,
          samples: spoken.samples,
          sampleRate: spoken.sampleRate,
          cues: extractExpressiveCues(spoken.samples, spoken.sampleRate),
        };
        yieldedLocal = 1;
      }
      if (yieldedLocal > 0) return;
      throw new Error("Local cached Qwen3-TTS GPU backend returned empty audio.");
    } catch (error) {
      const message = withoutSecrets(error instanceof Error ? error.message : String(error));
      hooks.setRuntimeFallback({ reason: "offline-or-unreachable", error: message });
      hooks.recordStatus({
        activeBackend: "onnx-fallback",
        fallbackReason: "offline-or-unreachable",
        lastError: message,
        lastLatencyMs: null,
        eligibility,
      });
      if (yieldedLocal === 0 && hooks.fallbackBackend.supports(language)) {
        yield* streamFromFallbackImpl(hooks.fallbackBackend, hooks.stripTags, clean, language, prosody, context);
        return;
      }
      throw new ExpressiveGpuTtsError("offline-or-unreachable", message);
    }
  }
  if (!eligibility.eligible || !eligibility.endpoint.url) {
    hooks.recordStatus({
      activeBackend: "onnx-fallback",
      fallbackReason: eligibility.reason,
      lastError: eligibility.endpoint.error ? withoutSecrets(eligibility.endpoint.error) : null,
      lastLatencyMs: hooks.getLastLatencyMs(),
      eligibility,
    });
    yield* streamFromFallbackImpl(hooks.fallbackBackend, hooks.stripTags, clean, language, prosody, context);
    return;
  }

  const cfg = hooks.currentConfig();
  const synthPath = cfg.endpointPath?.trim() || defaultSynthesisPath(cfg.engine);
  const pathCheck = validateRelativeEndpointPath(eligibility.endpoint.url, synthPath);
  if (!pathCheck.ok || !pathCheck.url) {
    const errMsg = pathCheck.ok ? "Invalid expressive TTS endpointPath." : pathCheck.error;
    hooks.setRuntimeFallback({ reason: "host-rejected", error: errMsg });
    hooks.recordStatus({
      activeBackend: "onnx-fallback",
      fallbackReason: "host-rejected",
      lastError: errMsg,
      lastLatencyMs: null,
      eligibility,
    });
    yield* streamFromFallbackImpl(hooks.fallbackBackend, hooks.stripTags, clean, language, prosody, context);
    return;
  }
  const synthUrl = pathCheck.url;
  const activeProfile = hooks.resolveProfile(String(cfg.engine), cfg.model);
  const safeSentence = hooks.stripTags(clean, activeProfile);
  const payloadBuf = Buffer.from(
    JSON.stringify(
      buildSynthesisPayload(cfg, clean, language, activeProfile, safeSentence, prosody),
    ),
    "utf8",
  );

  const started = hooks.now();
  let yieldedChunks = 0;

  try {
    const res = await hooks.openRequest({
      url: synthUrl,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept:
          cfg.responseFormat === "wav"
            ? "audio/wav, application/octet-stream"
            : "audio/pcm, application/octet-stream, audio/wav",
        ...hooks.buildAuthHeaders(cfg),
      },
      body: payloadBuf,
      timeoutMs: cfg.timeoutMs,
      pinnedCertSha256:
        synthUrl.protocol === "https:" ? eligibility.endpoint.pinnedSha256 : undefined,
      caCertPem: cfg.caCertPem,
      requirePrivateLanRemote: cfg.mode === "lan-pinned",
    });

    const expectedFormat =
      cfg.responseFormat === "wav" || /audio\/(?:wav|x-wav|wave)/i.test(res.contentType)
        ? "wav"
        : "pcm_s16le";
    const decoder = new StreamingAudioChunkDecoder({
      defaultSampleRate: cfg.sampleRate,
      expectedFormat,
    });

    for await (const rawChunk of res.body) {
      const decoded = decoder.push(rawChunk);
      if (!decoded || decoded.samples.length === 0) continue;
      if (yieldedChunks === 0) {
        hooks.setRuntimeFallback(null);
        hooks.recordStatus({
          activeBackend: "expressive-gpu",
          fallbackReason: "none",
          lastError: null,
          lastLatencyMs: Math.max(0, hooks.now() - started),
          eligibility,
        });
      }
      yield {
        chunkIndex: yieldedChunks,
        text: clean,
        partialPcm: yieldedChunks > 0,
        samples: decoded.samples,
        sampleRate: decoded.sampleRate,
        cues: extractExpressiveCues(decoded.samples, decoded.sampleRate),
      };
      yieldedChunks += 1;
    }

    if (yieldedChunks === 0) {
      throw new ExpressiveGpuTtsError(
        "http-error",
        "Expressive GPU TTS endpoint returned an empty audio stream.",
      );
    }
    return;
  } catch (error) {
    const classified = classifyNetworkError(error);
    const token = hooks.resolveAuthToken(cfg);
    const scrubbedMessage = scrubExpressiveText(classified.message, token);
    hooks.setRuntimeFallback({ reason: classified.reason, error: scrubbedMessage });
    hooks.recordStatus({
      activeBackend: "onnx-fallback",
      fallbackReason: classified.reason,
      lastError: scrubbedMessage,
      lastLatencyMs: null,
      eligibility,
    });

    // If no expressive audio has started playing yet, seamlessly fall back to local Kokoro-82M!
    if (yieldedChunks === 0 && hooks.fallbackBackend.supports(language)) {
      yield* streamFromFallbackImpl(hooks.fallbackBackend, hooks.stripTags, clean, language, prosody, context);
      return;
    }
    throw new ExpressiveGpuTtsError(classified.reason, scrubbedMessage);
  }
}

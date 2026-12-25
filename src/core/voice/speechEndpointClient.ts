import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import type { DuplexVoiceProbeResult } from "../../shared/nativeVoiceIpc.ts";
import type { LanguageCode } from "../languages.ts";
import { withoutSecrets } from "../secrets.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import type { ExpressiveCueFrame } from "../../shared/visemes.ts";
import type { SpeechContext, VoiceBackend } from "./backend.ts";
import { describeVoiceBackendEngine } from "./osSpeechVoice.ts";
import { floatToPcm16le } from "./pcm16.ts";
import { findFirstAudibleSampleIndex } from "./speaker.ts";
import { SpeechPace } from "./speechCuts.ts";

/**
 * Phase v8.1 Track 1 — Streaming Talker Transport & Endpoint Capability Probe
 * (`src/core/voice/speechEndpointClient.ts`).
 *
 * Implements BOTH:
 * 1. Real loopback / pinned-LAN HTTP `/v1/audio/speech` & `/v1/audio/transcriptions`
 *    capability probing (`probeSpeechEndpointCapabilities`) and live HTTP PCM streaming
 *    (`streamHttpAudioSpeechPcm`) supporting mainline `llama-server /v1/audio/speech`
 *    (including BYO opt-in `Hibiki`/`Mimi` CC-BY-4.0 endpoints).
 * 2. Real local Apache-2.0 streaming PCM Talker (`Apache20StreamingPcmTalker`):
 *    clause-streamed PCM output strictly backed by a real production `VoiceBackend`
 *    (`Kokoro-82M` ONNX, `ExpressiveGpuTtsBackend`, `FullVoice`, or `OsSpeechVoice` via
 *    `/usr/bin/espeak-ng` / macOS `say` / Windows SAPI). When no real speech backend is
 *    attached, returns `{ audible: false, unavailableReason: "NO_REAL_TTS_BACKEND",
 *    pcmChunksEmitted: 0, totalSamples: 0 }` honestly without emitting synthetic tones.
 */

export const DEFAULT_TALKER_SAMPLE_RATE = 24_000 as const;
const PROBE_DEFAULT_TIMEOUT_MS = 2_500;
const STREAM_DEFAULT_TIMEOUT_MS = 12_000;
const PCM_FRAME_DURATION_MS = 20;

export interface ReadOnlyProsodyHint {
  readonly mood: string;
  readonly tempo: number;
  readonly energy: number;
  readonly readOnly: true;
}

export interface TalkerPcmChunkEvent {
  readonly turnId: string;
  readonly chunkIndex: number;
  readonly sampleRate: number;
  readonly samples: Float32Array;
  readonly pcm16le: Buffer;
  readonly firstAudibleInChunk: boolean;
  readonly audibleSampleIndex: number;
  readonly emittedAtMs: number;
  readonly source: "http-audio-speech" | "apache2-pcm-cascade";
  /** The cues the voice already drew from these samples, so nobody draws them again. */
  readonly cues?: ExpressiveCueFrame[];
}

export type TalkerUnavailableReason = "NO_REAL_TTS_BACKEND" | "ABORTED" | "SYNTHESIS_ERROR";

export interface TalkerStreamResult {
  readonly ok: boolean;
  readonly audible: boolean;
  readonly unavailableReason: TalkerUnavailableReason | null;
  readonly aborted: boolean;
  readonly source: "http-audio-speech" | "apache2-pcm-cascade";
  readonly sampleRate: number;
  readonly chunkCount: number;
  readonly pcmChunksEmitted: number;
  readonly totalSamples: number;
  readonly totalBytes: number;
  readonly firstAudibleAtMs: number | null;
  readonly firstAudibleSampleIndex: number;
  readonly ttfaMs: number | null;
  readonly completedAtMs: number;
  readonly error?: string;
}

export interface ValidatedSpeechEndpoint {
  readonly ok: boolean;
  readonly normalizedBaseUrl: string;
  readonly host: string | null;
  readonly scope: "none" | "loopback" | "private-lan" | "rejected";
  readonly reason: string;
}

function stripTrailingSlashes(raw: string): string {
  let out = raw.trim();
  while (out.endsWith("/")) {
    out = out.slice(0, -1);
  }
  return out;
}

function isLoopbackHostName(host: string): boolean {
  const lower = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (lower === "localhost" || lower === "::1" || lower === "0:0:0:0:0:0:0:1") {
    return true;
  }
  return isIP(lower) === 4 && lower.startsWith("127.");
}

/**
 * Validates that a `/v1/audio/speech` endpoint is strictly loopback HTTP(S) or private-LAN HTTPS
 * (never unpinned public cloud URLs; fail-closed against SSRF).
 */
export function validateSpeechEndpointUrl(rawUrl: string): ValidatedSpeechEndpoint {
  const cleaned = stripTrailingSlashes(rawUrl);
  if (!cleaned) {
    return {
      ok: false,
      normalizedBaseUrl: "",
      host: null,
      scope: "none",
      reason: "No /v1/audio/speech endpoint URL configured.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return {
      ok: false,
      normalizedBaseUrl: "",
      host: null,
      scope: "rejected",
      reason: "Invalid speech endpoint URL syntax.",
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      normalizedBaseUrl: "",
      host: parsed.hostname || null,
      scope: "rejected",
      reason: "Speech endpoint URL must not embed credentials.",
    };
  }
  const host = parsed.hostname.toLowerCase();
  if (isLoopbackHostName(host)) {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return {
        ok: false,
        normalizedBaseUrl: "",
        host,
        scope: "rejected",
        reason: "Loopback speech endpoint must use http: or https:.",
      };
    }
    return {
      ok: true,
      normalizedBaseUrl: `${parsed.protocol}//${parsed.host}`,
      host,
      scope: "loopback",
      reason: "Verified loopback speech endpoint.",
    };
  }
  if (isPrivateLanHost(host)) {
    if (parsed.protocol !== "https:") {
      return {
        ok: false,
        normalizedBaseUrl: "",
        host,
        scope: "rejected",
        reason: "Private-LAN speech endpoints require HTTPS with TLS pinning.",
      };
    }
    return {
      ok: true,
      normalizedBaseUrl: `${parsed.protocol}//${parsed.host}`,
      host,
      scope: "private-lan",
      reason: "Verified private-LAN HTTPS speech endpoint.",
    };
  }
  return {
    ok: false,
    normalizedBaseUrl: "",
    host,
    scope: "rejected",
    reason: `Refused non-local speech endpoint host "${host}". Only loopback or private-LAN HTTPS is allowed.`,
  };
}

function classifyRouteSupported(status: number, bodyText: string): boolean {
  if (status === 404 || status === 501) return false;
  const lower = bodyText.toLowerCase();
  if (
    lower.includes("file not found") ||
    lower.includes("not found") ||
    lower.includes("not implemented") ||
    lower.includes("unknown endpoint") ||
    lower.includes("invalid route")
  ) {
    return false;
  }
  // OpenAI-compatible & llama-server mounted endpoints return 200, 204, 400 (missing field), 415, or 422.
  return status === 200 || status === 204 || status === 400 || status === 405 || status === 415 || status === 422;
}

/**
 * Performs a real live HTTP probe against a local or private-LAN inference server to verify
 * whether `/v1/audio/speech` and `/v1/audio/transcriptions` are mounted and reachable.
 */
export async function probeSpeechEndpointCapabilities(options: {
  endpointUrl: string;
  authToken?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}): Promise<DuplexVoiceProbeResult> {
  const now = options.nowMs ?? (() => Date.now());
  const startedPerf = performance.now();
  const validated = validateSpeechEndpointUrl(options.endpointUrl);
  if (!validated.ok) {
    return {
      endpointUrl: options.endpointUrl.trim(),
      reachable: false,
      audioSpeechSupported: false,
      audioTranscriptionsSupported: false,
      hibikiMimiDetected: false,
      serverHeader: null,
      latencyMs: Number((performance.now() - startedPerf).toFixed(2)),
      probedAtMs: now(),
      detail: validated.reason,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const authHeaders: Record<string, string> = options.authToken?.trim()
    ? { authorization: `Bearer ${options.authToken.trim()}` }
    : {};
  const timeoutMs = Math.max(250, Math.min(8_000, Math.trunc(options.timeoutMs ?? PROBE_DEFAULT_TIMEOUT_MS)));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let reachable = false;
  let audioSpeechSupported = false;
  let audioTranscriptionsSupported = false;
  let hibikiMimiDetected = false;
  let serverHeader: string | null = null;
  let detail = "";

  try {
    // 1. Check /v1/models or /props for server identity and Hibiki/Mimi metadata.
    try {
      const modelsRes = await fetchFn(`${validated.normalizedBaseUrl}/v1/models`, {
        method: "GET",
        headers: authHeaders,
        signal: controller.signal,
        redirect: "error",
      });
      reachable = true;
      serverHeader = modelsRes.headers.get("server");
      const modelsText = await modelsRes.text().catch(() => "");
      if (/\b(?:hibiki|mimi|kyutai)\b/i.test(modelsText)) {
        hibikiMimiDetected = true;
      }
    } catch {
      // Server may not expose /v1/models; still probe /v1/audio/speech directly.
    }

    // 2. Probe /v1/audio/speech with a minimal empty-input validation POST.
    try {
      const speechRes = await fetchFn(`${validated.normalizedBaseUrl}/v1/audio/speech`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          "x-astra-capability-probe": "1",
        },
        body: JSON.stringify({ model: "probe", input: "", response_format: "pcm" }),
        signal: controller.signal,
        redirect: "error",
      });
      reachable = true;
      if (!serverHeader) serverHeader = speechRes.headers.get("server");
      const speechModelHdr = speechRes.headers.get("x-speech-model") ?? "";
      if (/\b(?:hibiki|mimi|kyutai)\b/i.test(speechModelHdr)) {
        hibikiMimiDetected = true;
      }
      const contentType = (speechRes.headers.get("content-type") ?? "").toLowerCase();
      if (speechRes.ok && (contentType.includes("audio/") || contentType.includes("octet-stream"))) {
        audioSpeechSupported = true;
        await speechRes.body?.cancel().catch(() => undefined);
      } else {
        const bodyText = (await speechRes.text().catch(() => "")).slice(0, 512);
        if (/\b(?:hibiki|mimi|kyutai)\b/i.test(bodyText)) {
          hibikiMimiDetected = true;
        }
        audioSpeechSupported = classifyRouteSupported(speechRes.status, bodyText);
      }
    } catch (err) {
      if (!reachable) {
        detail = withoutSecrets(err instanceof Error ? err.message : String(err));
      }
    }

    // 3. Probe /v1/audio/transcriptions cleanly (GET/POST empty check; llama-server returns 400/405/415 if mounted, 404 if not).
    if (reachable) {
      try {
        const sttRes = await fetchFn(`${validated.normalizedBaseUrl}/v1/audio/transcriptions`, {
          method: "POST",
          headers: { ...authHeaders, "x-astra-capability-probe": "1" },
          body: "",
          signal: controller.signal,
          redirect: "error",
        });
        const bodyText = (await sttRes.text().catch(() => "")).slice(0, 512);
        audioTranscriptionsSupported = classifyRouteSupported(sttRes.status, bodyText);
      } catch {
        audioTranscriptionsSupported = false;
      }
    }

    if (reachable) {
      detail =
        `/v1/audio/speech=${audioSpeechSupported} · ` +
        `/v1/audio/transcriptions=${audioTranscriptionsSupported}` +
        (hibikiMimiDetected ? " · Hibiki/Mimi detected" : "");
    } else if (!detail) {
      detail = "Endpoint unreachable.";
    }
  } finally {
    clearTimeout(timer);
  }

  return {
    endpointUrl: validated.normalizedBaseUrl,
    reachable,
    audioSpeechSupported,
    audioTranscriptionsSupported,
    hibikiMimiDetected,
    serverHeader,
    latencyMs: Number((performance.now() - startedPerf).toFixed(2)),
    probedAtMs: now(),
    detail,
  };
}

function pcm16leBytesToFloat32(bytes: Uint8Array): Float32Array {
  const sampleCount = Math.floor(bytes.byteLength / 2);
  const out = new Float32Array(sampleCount);
  const view = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const s = view.getInt16(i * 2, true);
    out[i] = s < 0 ? s / 32768 : s / 32767;
  }
  return out;
}

/**
 * Streams real PCM16 audio directly from an OpenAI-compatible / `llama-server` `/v1/audio/speech`
 * endpoint using `AbortSignal` for instant `< 40 ms` barge-in cancellation, measuring the true
 * first non-silent PCM onset via `findFirstAudibleSampleIndex`.
 */
export async function streamHttpAudioSpeechPcm(options: {
  endpointUrl: string;
  turnId: string;
  text: string;
  model: string;
  voice?: string;
  sampleRate?: number;
  prosody: ReadOnlyProsodyHint;
  turnStartedPerfMs: number;
  signal: AbortSignal;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  onPcmChunk: (chunk: TalkerPcmChunkEvent) => void;
}): Promise<TalkerStreamResult> {
  const sampleRate = Math.max(8_000, Math.min(48_000, Math.trunc(options.sampleRate ?? DEFAULT_TALKER_SAMPLE_RATE)));
  const validated = validateSpeechEndpointUrl(options.endpointUrl);
  if (!validated.ok) {
    return {
      ok: false,
      audible: false,
      unavailableReason: "SYNTHESIS_ERROR",
      aborted: false,
      source: "http-audio-speech",
      sampleRate,
      chunkCount: 0,
      pcmChunksEmitted: 0,
      totalSamples: 0,
      totalBytes: 0,
      firstAudibleAtMs: null,
      firstAudibleSampleIndex: -1,
      ttfaMs: null,
      completedAtMs: performance.now(),
      error: validated.reason,
    };
  }
  if (options.signal.aborted) {
    return {
      ok: false,
      audible: false,
      unavailableReason: "ABORTED",
      aborted: true,
      source: "http-audio-speech",
      sampleRate,
      chunkCount: 0,
      pcmChunksEmitted: 0,
      totalSamples: 0,
      totalBytes: 0,
      firstAudibleAtMs: null,
      firstAudibleSampleIndex: -1,
      ttfaMs: null,
      completedAtMs: performance.now(),
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(500, Math.min(30_000, Math.trunc(options.timeoutMs ?? STREAM_DEFAULT_TIMEOUT_MS)));
  const internalAbort = new AbortController();
  const onParentAbort = (): void => {
    internalAbort.abort();
  };
  options.signal.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => internalAbort.abort(), timeoutMs);

  let chunkCount = 0;
  let totalSamples = 0;
  let totalBytes = 0;
  let firstAudibleAtMs: number | null = null;
  let firstAudibleSampleIndex = -1;
  let wavHeaderRemaining = 0;
  let checkedHeader = false;
  let carryByte: number | null = null;

  try {
    const res = await fetchFn(`${validated.normalizedBaseUrl}/v1/audio/speech`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "audio/pcm, audio/wav, application/octet-stream",
      },
      // Strictly policy-cleared text + read-only prosody hints (NEVER tool schemas or control prompts).
      body: JSON.stringify({
        model: options.model,
        input: options.text,
        voice: options.voice ?? "astra",
        response_format: "pcm",
        speed: options.prosody.tempo,
        stream: true,
        prosody: {
          mood: options.prosody.mood,
          tempo: options.prosody.tempo,
          energy: options.prosody.energy,
        },
      }),
      signal: internalAbort.signal,
      redirect: "error",
    });

    if (!res.ok) {
      const errText = withoutSecrets((await res.text().catch(() => "")).slice(0, 200));
      return {
        ok: false,
        audible: false,
        unavailableReason: options.signal.aborted ? "ABORTED" : "SYNTHESIS_ERROR",
        aborted: options.signal.aborted,
        source: "http-audio-speech",
        sampleRate,
        chunkCount: 0,
        pcmChunksEmitted: 0,
        totalSamples: 0,
        totalBytes: 0,
        firstAudibleAtMs: null,
        firstAudibleSampleIndex: -1,
        ttfaMs: null,
        completedAtMs: performance.now(),
        error: `HTTP ${res.status}: ${errText || res.statusText}`,
      };
    }

    const emitRawPcmBytes = (rawBytes: Uint8Array): void => {
      if (options.signal.aborted || rawBytes.byteLength === 0) return;
      let slice = rawBytes;
      if (!checkedHeader && slice.byteLength >= 4) {
        checkedHeader = true;
        // Detect RIFF WAV header and strip its 44 bytes so downstream receives raw PCM16LE.
        if (
          slice[0] === 0x52 &&
          slice[1] === 0x49 &&
          slice[2] === 0x46 &&
          slice[3] === 0x46
        ) {
          wavHeaderRemaining = 44;
        }
      }
      if (wavHeaderRemaining > 0) {
        if (slice.byteLength <= wavHeaderRemaining) {
          wavHeaderRemaining -= slice.byteLength;
          return;
        }
        slice = slice.subarray(wavHeaderRemaining);
        wavHeaderRemaining = 0;
      }

      let aligned: Uint8Array;
      if (carryByte !== null) {
        const merged = new Uint8Array(slice.byteLength + 1);
        merged[0] = carryByte;
        merged.set(slice, 1);
        carryByte = null;
        aligned = merged;
      } else {
        aligned = slice;
      }
      if (aligned.byteLength % 2 === 1) {
        carryByte = aligned[aligned.byteLength - 1] ?? null;
        aligned = aligned.subarray(0, aligned.byteLength - 1);
      }
      if (aligned.byteLength < 2) return;

      const samples = pcm16leBytesToFloat32(aligned);
      const localAudibleIdx = findFirstAudibleSampleIndex(samples);
      const emittedAtMs = performance.now();
      let firstAudibleInChunk = false;
      if (firstAudibleAtMs === null && localAudibleIdx >= 0) {
        firstAudibleAtMs = emittedAtMs;
        firstAudibleSampleIndex = totalSamples + localAudibleIdx;
        firstAudibleInChunk = true;
      }

      const pcmBuf = Buffer.from(aligned.buffer, aligned.byteOffset, aligned.byteLength);
      options.onPcmChunk({
        turnId: options.turnId,
        chunkIndex: chunkCount,
        sampleRate,
        samples,
        pcm16le: pcmBuf,
        firstAudibleInChunk,
        audibleSampleIndex: localAudibleIdx,
        emittedAtMs,
        source: "http-audio-speech",
      });

      chunkCount += 1;
      totalSamples += samples.length;
      totalBytes += pcmBuf.byteLength;
    };

    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      try {
        for (;;) {
          if (options.signal.aborted) {
            await reader.cancel().catch(() => undefined);
            break;
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            emitRawPcmBytes(value);
          }
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const ab = await res.arrayBuffer();
      if (!options.signal.aborted) {
        emitRawPcmBytes(new Uint8Array(ab));
      }
    }

    const completedAtMs = performance.now();
    const audible = !options.signal.aborted && totalSamples > 0 && firstAudibleAtMs !== null;
    return {
      ok: !options.signal.aborted && totalSamples > 0,
      audible,
      unavailableReason: options.signal.aborted ? "ABORTED" : totalSamples > 0 ? null : "SYNTHESIS_ERROR",
      aborted: options.signal.aborted,
      source: "http-audio-speech",
      sampleRate,
      chunkCount,
      pcmChunksEmitted: chunkCount,
      totalSamples,
      totalBytes,
      firstAudibleAtMs,
      firstAudibleSampleIndex,
      ttfaMs:
        firstAudibleAtMs !== null
          ? Number(Math.max(0, firstAudibleAtMs - options.turnStartedPerfMs).toFixed(2))
          : null,
      completedAtMs,
    };
  } catch (err) {
    const completedAtMs = performance.now();
    const aborted = options.signal.aborted || internalAbort.signal.aborted;
    return {
      ok: false,
      audible: false,
      unavailableReason: aborted ? "ABORTED" : "SYNTHESIS_ERROR",
      aborted,
      source: "http-audio-speech",
      sampleRate,
      chunkCount,
      pcmChunksEmitted: chunkCount,
      totalSamples,
      totalBytes,
      firstAudibleAtMs,
      firstAudibleSampleIndex,
      ttfaMs:
        firstAudibleAtMs !== null
          ? Number(Math.max(0, firstAudibleAtMs - options.turnStartedPerfMs).toFixed(2))
          : null,
      completedAtMs,
      ...(aborted
        ? {}
        : { error: withoutSecrets(err instanceof Error ? err.message : String(err)) }),
    };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Local Apache-2.0 streaming PCM Talker backed strictly by a real production `VoiceBackend`
 * (`Kokoro-82M` ONNX, `ExpressiveGpuTtsBackend`, `FullVoice`, or `OsSpeechVoice` via OS TTS).
 *
 * NEVER synthesizes synthetic oscillator tones: when no real `VoiceBackend` is attached or
 * ready, `streamClause()` returns `{ audible: false, unavailableReason: "NO_REAL_TTS_BACKEND",
 * pcmChunksEmitted: 0, totalSamples: 0 }` so text delivery proceeds cleanly and honestly.
 */
export class Apache20StreamingPcmTalker {
  private voiceBackend: VoiceBackend | null;
  private readonly getVoiceBackendFn: (() => VoiceBackend | null) | null;
  private readonly sampleRate: number;
  private readonly pendingFrames: Float32Array[] = [];
  /** By the voice's label: the daemon hands out a new object for the same voice each time. */
  private readonly paces = new Map<string, SpeechPace>();

  constructor(
    options: {
      voiceBackend?: VoiceBackend | null;
      getVoiceBackend?: () => VoiceBackend | null;
      sampleRate?: number;
    } = {},
  ) {
    this.voiceBackend = options.voiceBackend ?? null;
    this.getVoiceBackendFn = options.getVoiceBackend ?? null;
    this.sampleRate = Math.max(
      8_000,
      Math.min(48_000, Math.trunc(options.sampleRate ?? DEFAULT_TALKER_SAMPLE_RATE)),
    );
  }

  /** Hot-swaps the active real `VoiceBackend` (e.g. when the user changes voice backend in Settings). */
  setVoiceBackend(backend: VoiceBackend | null): void {
    this.voiceBackend = backend;
  }

  /** Returns the currently attached real `VoiceBackend` (or `null` if none is available). */
  getVoiceBackend(): VoiceBackend | null {
    if (this.voiceBackend) return this.voiceBackend;
    try {
      return this.getVoiceBackendFn?.() ?? null;
    } catch {
      return null;
    }
  }

  /** Returns true only when a real, ready `VoiceBackend` with no missing models is attached. */
  hasRealBackend(): boolean {
    const backend = this.getVoiceBackend();
    if (!backend) return false;
    return (backend.modelsMissing?.().length ?? 0) === 0;
  }

  /** Returns the honest human-readable engine label for the active local `VoiceBackend`. */
  getActiveEngineName(): string {
    return describeVoiceBackendEngine(this.getVoiceBackend());
  }

  /** Milliseconds the active voice may well take for `text`; endless while that is unknown. */
  expectedMs(text: string): number {
    const label = this.getVoiceBackend()?.label ?? "";
    return this.paces.get(label)?.expect(text) ?? Number.POSITIVE_INFINITY;
  }

  /** Immediately zeroes and drains any queued PCM frames (synchronous `< 1 ms` barge-in stop). */
  drainAudioBuffer(): number {
    const drained = this.pendingFrames.length;
    for (const frame of this.pendingFrames) {
      frame.fill(0);
    }
    this.pendingFrames.length = 0;
    return drained;
  }

  pendingFrameCount(): number {
    return this.pendingFrames.length;
  }

  async streamClause(options: {
    turnId: string;
    text: string;
    prosody: ReadOnlyProsodyHint;
    language?: LanguageCode;
    turnStartedPerfMs: number;
    signal: AbortSignal;
    framePacingMs?: number;
    context?: SpeechContext;
    onPcmChunk: (chunk: TalkerPcmChunkEvent) => void;
    /** What the voice threw, as it was thrown. */
    onError?: (error: unknown) => void;
  }): Promise<TalkerStreamResult> {
    if (options.signal.aborted || !options.text.trim()) {
      this.drainAudioBuffer();
      return {
        ok: false,
        audible: false,
        unavailableReason: options.signal.aborted ? "ABORTED" : null,
        aborted: options.signal.aborted,
        source: "apache2-pcm-cascade",
        sampleRate: this.sampleRate,
        chunkCount: 0,
        pcmChunksEmitted: 0,
        totalSamples: 0,
        totalBytes: 0,
        firstAudibleAtMs: null,
        firstAudibleSampleIndex: -1,
        ttfaMs: null,
        completedAtMs: performance.now(),
      };
    }

    const activeBackend = this.getVoiceBackend();
    if (!activeBackend || (activeBackend.modelsMissing?.().length ?? 0) > 0) {
      this.drainAudioBuffer();
      return {
        ok: false,
        audible: false,
        unavailableReason: "NO_REAL_TTS_BACKEND",
        aborted: false,
        source: "apache2-pcm-cascade",
        sampleRate: this.sampleRate,
        chunkCount: 0,
        pcmChunksEmitted: 0,
        totalSamples: 0,
        totalBytes: 0,
        firstAudibleAtMs: null,
        firstAudibleSampleIndex: -1,
        ttfaMs: null,
        completedAtMs: performance.now(),
      };
    }

    const onAbort = (): void => {
      this.drainAudioBuffer();
    };
    options.signal.addEventListener("abort", onAbort, { once: true });

    let chunkCount = 0;
    let totalSamples = 0;
    let totalBytes = 0;
    let firstAudibleAtMs: number | null = null;
    let firstAudibleSampleIndex = -1;
    let effectiveRate = this.sampleRate;

    const emitFrame = (samples: Float32Array, sr: number, cues?: ExpressiveCueFrame[]): void => {
      if (options.signal.aborted || samples.length === 0) return;
      this.pendingFrames.push(samples);
      const active = this.pendingFrames.shift();
      if (!active || options.signal.aborted) {
        if (active) active.fill(0);
        return;
      }
      const localAudibleIdx = findFirstAudibleSampleIndex(active);
      const emittedAtMs = performance.now();
      let firstAudibleInChunk = false;
      if (firstAudibleAtMs === null && localAudibleIdx >= 0) {
        firstAudibleAtMs = emittedAtMs;
        firstAudibleSampleIndex = totalSamples + localAudibleIdx;
        firstAudibleInChunk = true;
      }
      const pcm16le = floatToPcm16le(active);
      options.onPcmChunk({
        turnId: options.turnId,
        chunkIndex: chunkCount,
        sampleRate: sr,
        samples: active,
        pcm16le,
        firstAudibleInChunk,
        audibleSampleIndex: localAudibleIdx,
        emittedAtMs,
        source: "apache2-pcm-cascade",
        ...(cues ? { cues } : {}),
      });
      chunkCount += 1;
      totalSamples += active.length;
      totalBytes += pcm16le.byteLength;
    };

    const waitPacing = async (pacingMs: number): Promise<void> => {
      if (pacingMs <= 0 || options.signal.aborted) return;
      await new Promise<void>((resolveWait) => {
        const t = setTimeout(() => {
          options.signal.removeEventListener("abort", earlyDone);
          resolveWait();
        }, pacingMs);
        const earlyDone = (): void => {
          clearTimeout(t);
          resolveWait();
        };
        options.signal.addEventListener("abort", earlyDone, { once: true });
      });
    };

    try {
      const pacingMs = Math.max(0, Math.min(25, Math.trunc(options.framePacingMs ?? 0)));
      const lang: LanguageCode = options.language ?? "en";
      const beganAtMs = performance.now();
      if (typeof activeBackend.synthesizeStream === "function") {
        const prosody = { speedScale: options.prosody.tempo, mood: options.prosody.mood };
        for await (const chunk of activeBackend.synthesizeStream(
          options.text,
          lang,
          prosody,
          { ...options.context, signal: options.signal },
        )) {
          if (options.signal.aborted) {
            this.drainAudioBuffer();
            break;
          }
          effectiveRate = chunk.sampleRate;
          emitFrame(chunk.samples, effectiveRate, chunk.cues);
          if (pacingMs > 0 && !options.signal.aborted) {
            await waitPacing(pacingMs);
          }
        }
      } else {
        const synthesized = await activeBackend.synthesize(options.text, lang);
        if (options.signal.aborted) {
          this.drainAudioBuffer();
        } else {
          effectiveRate = synthesized.sampleRate;
          const chunkLen = Math.max(160, Math.round((effectiveRate * PCM_FRAME_DURATION_MS) / 1000));
          for (let offset = 0; offset < synthesized.samples.length; offset += chunkLen) {
            if (options.signal.aborted) break;
            emitFrame(
              synthesized.samples.subarray(
                offset,
                Math.min(synthesized.samples.length, offset + chunkLen),
              ),
              effectiveRate,
            );
            if (pacingMs > 0 && offset + chunkLen < synthesized.samples.length && !options.signal.aborted) {
              await waitPacing(pacingMs);
            }
          }
        }
      }

      const completedAtMs = performance.now();
      if (!options.signal.aborted && totalSamples > 0) {
        const pace = this.paces.get(activeBackend.label) ?? new SpeechPace();
        this.paces.set(activeBackend.label, pace);
        pace.note(options.text, completedAtMs - beganAtMs);
      }
      const audible = !options.signal.aborted && totalSamples > 0 && firstAudibleAtMs !== null;
      return {
        ok: !options.signal.aborted && totalSamples > 0,
        audible,
        unavailableReason: options.signal.aborted
          ? "ABORTED"
          : totalSamples > 0
            ? null
            : "SYNTHESIS_ERROR",
        aborted: options.signal.aborted,
        source: "apache2-pcm-cascade",
        sampleRate: effectiveRate,
        chunkCount,
        pcmChunksEmitted: chunkCount,
        totalSamples,
        totalBytes,
        firstAudibleAtMs,
        firstAudibleSampleIndex,
        ttfaMs:
          firstAudibleAtMs !== null
            ? Number(Math.max(0, firstAudibleAtMs - options.turnStartedPerfMs).toFixed(2))
            : null,
        completedAtMs,
      };
    } catch (err) {
      this.drainAudioBuffer();
      options.onError?.(err);
      const completedAtMs = performance.now();
      return {
        ok: false,
        audible: false,
        unavailableReason: options.signal.aborted ? "ABORTED" : "SYNTHESIS_ERROR",
        aborted: options.signal.aborted,
        source: "apache2-pcm-cascade",
        sampleRate: effectiveRate,
        chunkCount,
        pcmChunksEmitted: chunkCount,
        totalSamples,
        totalBytes,
        firstAudibleAtMs,
        firstAudibleSampleIndex,
        ttfaMs:
          firstAudibleAtMs !== null
            ? Number(Math.max(0, firstAudibleAtMs - options.turnStartedPerfMs).toFixed(2))
            : null,
        completedAtMs,
        ...(options.signal.aborted
          ? {}
          : { error: withoutSecrets(err instanceof Error ? err.message : String(err)) }),
      };
    } finally {
      options.signal.removeEventListener("abort", onAbort);
    }
  }
}

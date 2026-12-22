import { scrubAudioBuffer } from "../../core/omniAudioInput.ts";
import type { ReceiptBoundUtteranceBus } from "../../core/receiptUtteranceBus.ts";
import type { NlmsEchoCanceller } from "../../core/voice/aec.ts";
import { PolyphaseFirDecimator, type Aec3EchoCanceller } from "../../core/voice/aec3.ts";
import type { Listener } from "../../core/voice/listener.ts";
import type { SelfEchoDetector } from "../../core/voice/selfEcho.ts";
import type {
  SpeculativePrefetchKind,
  StreamingVoiceCascade,
  StreamingVoiceMicStepResult,
} from "../../core/voice/streamingVoiceCascade.ts";
import {
  extractAudioPayload,
  REF_SAMPLE_RATE,
  type PlaybackReferenceRing,
} from "../voice/microFillerCache.ts";

const MAX_TONE_PCM_SAMPLES = 16_000 * 5;

export interface UtterancePcmBuffer {
  push(chunk: Float32Array): void;
  clear(): void;
  take(): Float32Array;
  getPendingVadTrimmedAudio(): Float32Array | null;
  setPendingVadTrimmedAudio(audio: Float32Array | null): void;
}

export function createUtterancePcmBuffer(): UtterancePcmBuffer {
  let utterancePcmChunks: Float32Array[] = [];
  let utterancePcmSamples = 0;
  let pendingVadTrimmedAudio: Float32Array | null = null;

  function clear(): void {
    for (const chunk of utterancePcmChunks) scrubAudioBuffer(chunk);
    utterancePcmChunks = [];
    utterancePcmSamples = 0;
    if (pendingVadTrimmedAudio) {
      scrubAudioBuffer(pendingVadTrimmedAudio);
      pendingVadTrimmedAudio = null;
    }
  }

  function push(chunk: Float32Array): void {
    utterancePcmChunks.push(chunk);
    utterancePcmSamples += chunk.length;
    while (utterancePcmSamples > MAX_TONE_PCM_SAMPLES && utterancePcmChunks.length > 1) {
      const dropped = utterancePcmChunks.shift();
      if (dropped) {
        utterancePcmSamples -= dropped.length;
        scrubAudioBuffer(dropped);
      }
    }
  }

  function take(): Float32Array {
    // Prefer `Listener`'s VAD-trimmed utterance PCM so pre-speech room noise cannot skew vocal
    // tone classification; fall back to the bounded raw PCM ring only when VAD audio is absent.
    const vadAudio =
      pendingVadTrimmedAudio && pendingVadTrimmedAudio.length > 0
        ? pendingVadTrimmedAudio.slice()
        : null;
    if (vadAudio) {
      clear();
      return vadAudio;
    }
    if (utterancePcmSamples === 0 || utterancePcmChunks.length === 0) {
      clear();
      return new Float32Array(0);
    }
    const merged = new Float32Array(utterancePcmSamples);
    let offset = 0;
    for (const chunk of utterancePcmChunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    clear();
    return merged;
  }

  return {
    push,
    clear,
    take,
    getPendingVadTrimmedAudio: () => pendingVadTrimmedAudio,
    setPendingVadTrimmedAudio: (audio) => {
      pendingVadTrimmedAudio = audio;
    },
  };
}

export interface FeedAudioContext {
  isListening: () => boolean;
  isMicMuted: () => boolean;
  isSpeakerPlaying: () => boolean;
  incrementAudioBlocks: () => void;
  getActiveDecimator: () => PolyphaseFirDecimator | null;
  setActiveDecimator: (dec: PolyphaseFirDecimator) => void;
  getActiveAec3: () => Aec3EchoCanceller | null;
  getActiveAec3RefRing: () => PlaybackReferenceRing | null;
  legacyAec: NlmsEchoCanceller | undefined;
  legacyRefRing: PlaybackReferenceRing | null;
  selfEchoDetector: SelfEchoDetector;
  utteranceBus: ReceiptBoundUtteranceBus;
  pcmBuffer: UtterancePcmBuffer;
  getListener: () => Listener | null;
}

export function feedAudioFrame(ctx: FeedAudioContext, payload: unknown): void {
  const extracted = extractAudioPayload(payload);
  // A second of audio at most per message; anything larger is not from our capture code.
  if (!ctx.isListening() || ctx.isMicMuted() || !extracted || extracted.samples.length > extracted.sampleRate) {
    return;
  }
  ctx.incrementAudioBlocks();
  let mic16k = extracted.samples;
  if (
    extracted.sampleRate > REF_SAMPLE_RATE &&
    extracted.sampleRate % REF_SAMPLE_RATE === 0
  ) {
    let activeDecimator = ctx.getActiveDecimator();
    if (!activeDecimator || activeDecimator.inputSampleRate !== extracted.sampleRate) {
      activeDecimator = new PolyphaseFirDecimator({
        inputSampleRate: extracted.sampleRate,
        outputSampleRate: REF_SAMPLE_RATE,
      });
      ctx.setActiveDecimator(activeDecimator);
    }
    mic16k = activeDecimator.process(extracted.samples);
  }
  if (ctx.isSpeakerPlaying()) {
    const activeAec3 = ctx.getActiveAec3();
    const activeAec3RefRing = ctx.getActiveAec3RefRing();
    const refForAec3 =
      activeAec3 && activeAec3RefRing && !ctx.legacyAec
        ? activeAec3RefRing.pull(mic16k.length)
        : null;
    const refForSelfEcho = ctx.selfEchoDetector.consumePlaybackReference(mic16k.length);
    const activeRef =
      refForSelfEcho && refForSelfEcho.length > 0
        ? refForSelfEcho
        : refForAec3 && refForAec3.length > 0
          ? refForAec3
          : null;
    const echoEval = activeRef ? ctx.selfEchoDetector.evaluateAcousticEcho(mic16k, activeRef) : null;
    if (refForSelfEcho) scrubAudioBuffer(refForSelfEcho);
    if (echoEval?.isSelfEcho) {
      if (activeAec3 && refForAec3 && refForAec3.length > 0) {
        const suppressedOut = activeAec3.process(mic16k, refForAec3);
        scrubAudioBuffer(suppressedOut);
      }
      if (refForAec3) scrubAudioBuffer(refForAec3);
      if (ctx.legacyAec && ctx.legacyRefRing) {
        const legacyRef = ctx.legacyRefRing.pull(mic16k.length);
        if (legacyRef) scrubAudioBuffer(legacyRef);
      }
      return;
    }
    if (activeAec3 && refForAec3 && refForAec3.length > 0) {
      mic16k = activeAec3.process(mic16k, refForAec3);
    }
    if (refForAec3) scrubAudioBuffer(refForAec3);
  }
  const copy = mic16k.slice();
  ctx.utteranceBus.sentinel.ingestAudioFrame(copy);
  ctx.pcmBuffer.push(copy);
  ctx.getListener()?.feed(mic16k);
}

export interface StreamingMicFrameContext {
  isListening: () => boolean;
  isMicMuted: () => boolean;
  isHandsOff: () => boolean;
  isScreenLocked: () => boolean;
  getStreamingCascade: () => StreamingVoiceCascade | null;
  pcmBuffer: UtterancePcmBuffer;
  handleUtterance: (text: string, sttMs: number) => Promise<unknown>;
}

export async function runStreamingMicFrame(
  ctx: StreamingMicFrameContext,
  samples: Float32Array,
  options: {
    sampleRate?: number;
    vadProbability?: number;
    prefetchKindHint?: SpeculativePrefetchKind;
  } = {},
): Promise<StreamingVoiceMicStepResult | null> {
  if (!ctx.isListening() || ctx.isMicMuted()) return null;
  const activeStreamingCascade = ctx.getStreamingCascade();
  if (!activeStreamingCascade) return null;
  activeStreamingCascade.setHandsOff(ctx.isHandsOff());
  activeStreamingCascade.setLocked(ctx.isScreenLocked());
  const step = await activeStreamingCascade.processMicFrame(samples, {
    ...(options.vadProbability !== undefined ? { vadProbability: options.vadProbability } : {}),
    ...(options.prefetchKindHint ? { prefetchKindHint: options.prefetchKindHint } : {}),
  });
  if (step.cleaned16k.length > 0) {
    ctx.pcmBuffer.push(step.cleaned16k.slice());
  }
  if (step.finalEvent?.text) {
    await ctx.handleUtterance(step.finalEvent.text, Math.round(step.aecMs));
  }
  return step;
}

/**
 * Sound in and out of the window: the microphone feed that goes to the listener, and
 * playback of her spoken sentences with a loudness reading for moving her mouth.
 *
 * Both capture and playback share ONE single `AudioContext` so Chromium's WebRTC APM
 * (`echoCancellation` / `noiseSuppression` / `autoGainControl`) is strictly clock-locked
 * to the exact speaker output stream without software JS NLMS.
 */

import { BARGE_IN_CHUNK_SAMPLES, sliceBargeInFrames } from "../../core/voice/aec.ts";
import {
  MicHotplugController,
  type MediaStreamLike,
  type MicBlockedFlags,
} from "../../core/voice/micHotplug.ts";
import type { VoicePlaybackAck } from "../../shared/ipc.ts";
import type {
  AudioInputDeviceInfo,
  MicDevicePreference,
  MicHotplugState,
} from "../../shared/nativeVoiceIpc.ts";

export { sliceBargeInFrames };

const MIC_RATE = 16_000;

export interface VoicePlaybackSchedule {
  startAtSec: number;
  durationSec: number;
  startAtWallMs: number;
  audioCurrentTimeSec: number;
}

export interface VoicePlayOptions {
  gainScale?: number;
  chunkId?: number;
  text?: string;
  /** Tighter seam (`15 ms`) for contiguous streaming TTS clauses vs sentence breath (`110 ms`). */
  streaming?: boolean;
}

export interface VoiceCallbacks {
  /** Microphone audio, mono at 16 kHz. */
  onMicAudio(samples: Float32Array): void;
  /** Her voice started or stopped coming out of the speakers. */
  onSpeakingChange(speaking: boolean): void;
  /** Loudness of what she is saying right now, 0 to 1, for lip movement. Null when silent. */
  onLevel(level: number | null): void;
  /** Optional wall-clock scheduling ACK fired immediately when `source.start(startAt)` runs. */
  onPlaybackScheduled?(ack: VoicePlaybackAck): void;
  /** Optional hot-plug status / device-list updates for Settings UI & diagnostics (`V-6a`). */
  onMicHotplugState?(state: MicHotplugState): void;
  /** Optional dynamic mute / hands-off guard queried before automatic USB mic rebinds (`V-6a`). */
  isHotplugBlocked?(): MicBlockedFlags;
  /** Optional initial microphone device preference (`V-6a`). */
  micPreference?: Partial<MicDevicePreference>;
  /** Optional debounce override (ms) for USB `devicechange` rebinds (default 250 ms). */
  micHotplugDebounceMs?: number;
}

/** Downsamples mono float PCM from `fromRate` Hz to 16 kHz using linear interpolation. */
export function downsampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  if (input.length === 0 || !Number.isFinite(fromRate) || fromRate <= 0 || fromRate === MIC_RATE) {
    return input;
  }
  const ratio = fromRate / MIC_RATE;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = input[idx] ?? 0;
    const b = input[Math.min(input.length - 1, idx + 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export class VoiceIO {
  private readonly callbacks: VoiceCallbacks;
  private readonly micHotplug: MicHotplugController;
  private micStream: MediaStream | null = null;
  /** Single shared clock-locked AudioContext used by BOTH mic capture and TTS playback. */
  private audioContext: AudioContext | null = null;
  private workletLoaded = false;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micCaptureNode: AudioWorkletNode | null = null;
  private micPending16k = new Float32Array(0);
  private analyser: AnalyserNode | null = null;
  private readonly playing = new Set<AudioBufferSourceNode>();
  private nextStartAt = 0;
  private speaking = false;
  private levelFrame = 0;

  constructor(callbacks: VoiceCallbacks) {
    this.callbacks = callbacks;
    this.micHotplug = new MicHotplugController({
      preference: callbacks.micPreference,
      debounceMs: callbacks.micHotplugDebounceMs,
      isBlocked: callbacks.isHotplugBlocked,
      onStreamBound: async (stream) => {
        await this.attachMicStream(stream);
      },
      onStreamLost: () => {
        this.detachMicSourceOnly();
      },
      onStateChange: (state) => {
        this.callbacks.onMicHotplugState?.(state);
      },
    });
  }

  get micOn(): boolean {
    return this.micStream !== null || this.micHotplug.isWanted;
  }

  get isSpeaking(): boolean {
    return this.speaking;
  }

  /** Lists currently enumerated `audioinput` devices without opening capture. */
  listAudioInputDevices(): Promise<AudioInputDeviceInfo[]> {
    return this.micHotplug.listDevices();
  }

  /** Updates preferred USB/OS microphone device and seamlessly rebinds if active. */
  selectMicDevice(preference: Partial<MicDevicePreference>): Promise<MicHotplugState> {
    return this.micHotplug.setPreference(preference);
  }

  /** Current USB mic hot-plug & active device status snapshot. */
  getMicHotplugState(): MicHotplugState {
    return this.micHotplug.getState();
  }

  /** Updates mute / hands-off guard so `devicechange` never silently re-opens a muted mic. */
  setHotplugBlockedState(flags: MicBlockedFlags): void {
    this.micHotplug.setBlockedState(flags);
  }

  /** Exposes the single shared `AudioContext` (capture + playback) for clock sync and tests. */
  getAudioContext(): AudioContext | null {
    return this.audioContext;
  }

  /** Current `AudioContext.currentTime` in seconds (or wall fallback before first audio). */
  currentAudioTime(): number {
    const t = this.audioContext?.currentTime;
    return typeof t === "number" && Number.isFinite(t) ? t : performance.now() / 1000;
  }

  private ensureAudioContext(): AudioContext {
    if (!this.audioContext || this.audioContext.state === "closed") {
      this.audioContext = new AudioContext();
      this.workletLoaded = false;
      this.analyser = null;
      this.nextStartAt = 0;
    }
    if (this.audioContext.state === "suspended") {
      void this.audioContext.resume();
    }
    return this.audioContext;
  }

  private ensureAnalyser(context: AudioContext): AnalyserNode {
    if (!this.analyser) {
      this.analyser = context.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.connect(context.destination);
    }
    return this.analyser;
  }

  private pushMicBlock(raw: Float32Array, contextRate: number): void {
    const samples16k = downsampleTo16k(raw, contextRate);
    if (this.micPending16k.length === 0 && samples16k.length % BARGE_IN_CHUNK_SAMPLES === 0) {
      for (const frame of sliceBargeInFrames(samples16k)) {
        this.callbacks.onMicAudio(frame);
      }
      return;
    }
    const merged = new Float32Array(this.micPending16k.length + samples16k.length);
    merged.set(this.micPending16k, 0);
    merged.set(samples16k, this.micPending16k.length);
    const fullCount = Math.floor(merged.length / BARGE_IN_CHUNK_SAMPLES) * BARGE_IN_CHUNK_SAMPLES;
    if (fullCount > 0) {
      for (const frame of sliceBargeInFrames(merged.subarray(0, fullCount))) {
        this.callbacks.onMicAudio(frame);
      }
    }
    this.micPending16k = merged.slice(fullCount);
  }

  private async attachMicStream(streamLike: MediaStreamLike): Promise<void> {
    const stream = streamLike as MediaStream;
    const context = this.ensureAudioContext();
    if (!this.workletLoaded) {
      await context.audioWorklet.addModule("./mic-worklet.js");
      this.workletLoaded = true;
    }
    if (!this.micCaptureNode) {
      const capture = new AudioWorkletNode(context, "mic-capture", { numberOfOutputs: 0 });
      capture.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (!event.data || event.data.length === 0) return;
        this.pushMicBlock(event.data, context.sampleRate || MIC_RATE);
      };
      this.micCaptureNode = capture;
    }
    try {
      this.micSource?.disconnect?.();
    } catch {
      // Ignore already-disconnected source node during hot-plug swap.
    }
    const source = context.createMediaStreamSource(stream);
    source.connect(this.micCaptureNode);
    this.micStream = stream;
    this.micSource = source;
    this.micPending16k = new Float32Array(0);
  }

  private detachMicSourceOnly(): void {
    this.micStream = null;
    this.micPending16k = new Float32Array(0);
    try {
      this.micSource?.disconnect?.();
    } catch {
      // Ignore already-disconnected source node.
    }
    this.micSource = null;
  }

  /** Opens the microphone on the shared clock-locked `AudioContext`. Rejects when unavailable or refused. */
  async startMic(preferredDeviceId?: string): Promise<void> {
    if (preferredDeviceId !== undefined) {
      await this.micHotplug.setPreference({ preferredDeviceId });
    }
    if (this.micStream) return;
    await this.micHotplug.start();
  }

  stopMic(): void {
    this.micHotplug.stop();
    this.detachMicSourceOnly();
    if (this.micCaptureNode) {
      this.micCaptureNode.port.onmessage = null;
      try {
        this.micCaptureNode.disconnect?.();
      } catch {
        // Ignore already-disconnected worklet node.
      }
      this.micCaptureNode = null;
    }
  }

  /**
   * Queues one sentence or streaming clause onto the shared `AudioContext` and returns
   * its exact `AudioContext.currentTime` scheduling bounds for clock-locked lip-sync.
   */
  play(
    samples: Float32Array,
    sampleRate: number,
    options: VoicePlayOptions = {},
  ): VoicePlaybackSchedule | null {
    if (samples.length === 0) return null;
    const context = this.ensureAudioContext();
    const analyser = this.ensureAnalyser(context);

    const buffer = context.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);
    const source = context.createBufferSource();
    source.buffer = buffer;

    const gainScale =
      options.gainScale !== undefined && Number.isFinite(options.gainScale)
        ? Math.max(0.15, Math.min(1.25, options.gainScale))
        : 1.0;
    if (Math.abs(gainScale - 1.0) > 0.01 && typeof context.createGain === "function") {
      const gain = context.createGain();
      gain.gain.value = gainScale;
      source.connect(gain);
      gain.connect(analyser);
    } else {
      source.connect(analyser);
    }

    // Tighter seam between streaming clauses; natural short breath between full sentences.
    const gapSec = options.streaming ? 0.015 : 0.11;
    const nowCtxSec = context.currentTime;
    const startAt = Math.max(nowCtxSec + 0.02, this.nextStartAt + gapSec);
    source.start(startAt);
    this.nextStartAt = startAt + buffer.duration;
    this.playing.add(source);

    const startAtWallMs = Date.now() + Math.max(0, (startAt - nowCtxSec) * 1000);
    this.callbacks.onPlaybackScheduled?.({
      ...(options.chunkId !== undefined ? { chunkId: options.chunkId } : {}),
      ...(options.text ? { text: options.text } : {}),
      startedAtMs: startAtWallMs,
      durationMs: buffer.duration * 1000,
    });

    source.onended = () => {
      this.playing.delete(source);
      if (this.playing.size === 0) this.setSpeaking(false);
    };
    this.setSpeaking(true);

    return {
      startAtSec: startAt,
      durationSec: buffer.duration,
      startAtWallMs,
      audioCurrentTimeSec: nowCtxSec,
    };
  }

  /** Plays a gentle `<50ms` zero-wait Day-1 Wake-Up harmonic chime on the shared `AudioContext`. */
  playWakeUpChime(gainScale = 0.08): boolean {
    if (typeof AudioContext === "undefined") return false;
    try {
      const context = this.ensureAudioContext();
      if (typeof context.createOscillator !== "function" || typeof context.createGain !== "function") {
        return false;
      }
      const now = context.currentTime + 0.01;
      const notes = [523.25, 659.25, 783.99];
      const clampedGain = Math.max(0.01, Math.min(0.18, gainScale));
      notes.forEach((freq, idx) => {
        const osc = context.createOscillator();
        const gain = context.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now + idx * 0.065);
        gain.gain.setValueAtTime(0.0001, now + idx * 0.065);
        gain.gain.exponentialRampToValueAtTime(clampedGain, now + idx * 0.065 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.065 + 0.19);
        osc.connect(gain);
        gain.connect(context.destination);
        osc.start(now + idx * 0.065);
        osc.stop(now + idx * 0.065 + 0.21);
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Stops her mid-word and drops anything queued. Safe and idempotent when idle. */
  stopPlayback(): void {
    if (this.playing.size > 0) {
      for (const source of [...this.playing]) {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // not started yet, or already finished
        }
        try {
          source.disconnect();
        } catch {
          // ignore disconnect errors on closed nodes
        }
      }
      this.playing.clear();
    }
    this.nextStartAt = 0;
    this.setSpeaking(false);
  }

  /** Releases mic tracks, hot-plug listeners, playback sources, and the shared `AudioContext`. */
  dispose(): void {
    this.stopMic();
    this.micHotplug.dispose();
    this.stopPlayback();
    void this.audioContext?.close().catch(() => undefined);
    this.audioContext = null;
    this.analyser = null;
    this.workletLoaded = false;
  }

  private setSpeaking(speaking: boolean): void {
    if (speaking === this.speaking) return;
    this.speaking = speaking;
    this.callbacks.onSpeakingChange(speaking);
    if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(this.levelFrame);
    if (speaking) this.trackLevel();
    else this.callbacks.onLevel(null);
  }

  private trackLevel(): void {
    const analyser = this.analyser;
    if (!analyser || !this.speaking) return;
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const sample of data) sum += sample * sample;
    // Speech sits around 0.05 to 0.2 RMS; stretch that to a full mouth range.
    this.callbacks.onLevel(Math.min(1, Math.sqrt(sum / data.length) * 6));
    if (typeof requestAnimationFrame === "function") {
      this.levelFrame = requestAnimationFrame(() => this.trackLevel());
    }
  }
}

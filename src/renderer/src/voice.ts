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
import {
  SpatialHrtfAudioEngine,
  type RoomHandoffSpatialTarget,
  type SpatialAudioSphericalCoords,
  type SpatialHrtfAudioStatus,
} from "./spatialHrtfAudio.ts";

export { sliceBargeInFrames };

const MIC_RATE = 16_000;
const WORKLET_JITTER_BUFFER_SEC = 0.01; // 10 ms ring-buffer jitter absorption
const WORKLET_CROSSFADE_SEC = 0.005; // 5 ms clickless overlap-add crossfade
const FILLER_ABORT_FADE_MS = 25; // 25 ms clickless crossfade abort on TTS frame 0 arrival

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
  /** Tighter seam (`15 ms` fallback / `5 ms` overlap-add worklet) for streaming clauses vs sentence breath (`110 ms`). */
  streaming?: boolean;
  /** Marks a micro-filler/earcon clip so incoming TTS frame 0 triggers a 25 ms clickless crossfade abort. */
  isFiller?: boolean;
  /** Optional explicit crossfade abort duration in ms (default `25 ms` when interrupting a playing filler). */
  abortFillerFadeMs?: number;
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
  /** Optional: her audio was stopped; `at` (epoch ms) is when silence is heard, after the fade. */
  onPlaybackStopped?(s: { at: number }): void;
  /** Optional hot-plug status / device-list updates for Settings UI & diagnostics (`V-6a`). */
  onMicHotplugState?(state: MicHotplugState): void;
  /** Optional dynamic mute / hands-off guard queried before automatic USB mic rebinds (`V-6a`). */
  isHotplugBlocked?(): MicBlockedFlags;
  /** Optional initial microphone device preference (`V-6a`). */
  micPreference?: Partial<MicDevicePreference>;
  /** Optional debounce override (ms) for USB `devicechange` rebinds (default 250 ms). */
  micHotplugDebounceMs?: number;
}

/** Resamples mono float PCM from `fromRate` Hz to `toRate` Hz using linear interpolation. */
export function resampleMono(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (
    input.length === 0 ||
    !Number.isFinite(fromRate) ||
    !Number.isFinite(toRate) ||
    fromRate <= 0 ||
    toRate <= 0 ||
    fromRate === toRate
  ) {
    return input;
  }
  const ratio = fromRate / toRate;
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

/** Downsamples mono float PCM from `fromRate` Hz to 16 kHz using linear interpolation. */
export function downsampleTo16k(input: Float32Array, fromRate: number): Float32Array {
  return resampleMono(input, fromRate, MIC_RATE);
}

interface PlaybackWorkletMessage {
  type?: string;
  rms?: number;
  chunkId?: number;
  text?: string;
  audioTimeSec?: number;
  durationSec?: number;
}

interface ActiveFallbackSource {
  source: AudioBufferSourceNode;
  gain: GainNode | null;
  isFiller: boolean;
}

export class VoiceIO {
  private readonly callbacks: VoiceCallbacks;
  private readonly micHotplug: MicHotplugController;
  private micStream: MediaStream | null = null;
  /** Single shared clock-locked AudioContext used by BOTH mic capture and TTS playback. */
  private audioContext: AudioContext | null = null;
  private workletLoaded = false;
  private playbackWorkletState: "idle" | "loading" | "ready" | "fallback" = "idle";
  private playbackWorkletPromise: Promise<boolean> | null = null;
  private playbackNode: AudioWorkletNode | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private micCaptureNode: AudioWorkletNode | null = null;
  private micPending16k = new Float32Array(0);
  private analyser: AnalyserNode | null = null;
  /** Phase v5.2 Web Audio HRTF `PannerNode` spatializer (graceful headless/stereo fallback). */
  private readonly spatialAudio = new SpatialHrtfAudioEngine();
  /** Pre-allocated reusable RMS meter buffer (eliminates 60-fps Float32Array GC allocation). */
  private meterBuffer: Float32Array<ArrayBuffer> | null = null;
  private meterBufferAllocations = 0;
  private readonly playing = new Set<ActiveFallbackSource>();
  private workletPendingChunks = 0;
  private fillerPlaying = false;
  private nextStartAt = 0;
  private fallbackEndAtSec = 0;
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

  /** Active playback path: AudioWorklet ring buffer when supported, else AudioBufferSourceNode fallback. */
  get playbackMode(): "worklet" | "buffer-source" {
    return this.playbackWorkletState === "ready" && this.playbackNode !== null
      ? "worklet"
      : "buffer-source";
  }

  /** Number of times the reusable RMS meter buffer was allocated (1 across an entire session). */
  getMeterBufferAllocations(): number {
    return this.meterBufferAllocations;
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

  /** Smoothly positions Astra's voice in 3D HRTF space (`azimuthDeg`, `elevationDeg`, `distanceMeters`). */
  setSpatialPlacement(
    coords: Partial<SpatialAudioSphericalCoords>,
    options?: { immediate?: boolean },
  ): SpatialHrtfAudioStatus {
    return this.spatialAudio.setTargetSpherical(coords, options);
  }

  /** Positions Astra's voice to match normalized desktop avatar coordinates (`normX`, `normY` in `[-1, 1]`). */
  setDesktopAvatarPosition(
    normX: number,
    normY: number,
    distanceMeters?: number,
    options?: { immediate?: boolean },
  ): SpatialHrtfAudioStatus {
    return this.spatialAudio.setDesktopAvatarPlacement(normX, normY, distanceMeters, options);
  }

  /** Updates spatial HRTF localization during multi-room satellite handoffs. */
  localizeForRoomHandoff(
    target: RoomHandoffSpatialTarget,
    options?: { immediate?: boolean },
  ): SpatialHrtfAudioStatus {
    return this.spatialAudio.localizeForRoomHandoff(target, options);
  }

  /** Advances smooth HRTF coordinate interpolation by `dtSec` seconds. */
  stepSpatialAudio(dtSec: number): SpatialHrtfAudioStatus {
    return this.spatialAudio.stepInterpolation(dtSec);
  }

  /** Returns live Web Audio HRTF `PannerNode` spatialization status & coordinates. */
  getSpatialAudioStatus(): SpatialHrtfAudioStatus {
    return this.spatialAudio.getStatus();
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
      this.playbackWorkletState = "idle";
      this.playbackWorkletPromise = null;
      this.playbackNode = null;
      this.workletPendingChunks = 0;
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
      const spatialInput = this.spatialAudio.attach(context, context.destination);
      this.analyser.connect((spatialInput as AudioNode | null) ?? context.destination);
      this.ensureMeterBuffer(this.analyser.fftSize);
    }
    return this.analyser;
  }

  private ensureMeterBuffer(size: number): Float32Array<ArrayBuffer> {
    const safeSize = Math.max(64, size || 1024);
    if (!this.meterBuffer || this.meterBuffer.length !== safeSize) {
      this.meterBuffer = new Float32Array(safeSize);
      this.meterBufferAllocations += 1;
    }
    return this.meterBuffer;
  }

  private supportsPlaybackWorklet(context: AudioContext): boolean {
    return (
      typeof AudioWorkletNode === "function" &&
      typeof AudioWorkletNode.prototype?.connect === "function" &&
      typeof context.audioWorklet?.addModule === "function"
    );
  }

  /**
   * Loads the `playback-worklet.js` circular ring buffer onto the shared `AudioContext`.
   * Gracefully falls back to `AudioBufferSourceNode` in headless/jsdom/happy-dom environments
   * without full `AudioWorklet` support.
   */
  async preparePlayback(): Promise<boolean> {
    if (typeof AudioContext === "undefined") {
      this.playbackWorkletState = "fallback";
      return false;
    }
    const context = this.ensureAudioContext();
    if (this.playbackWorkletState === "ready" && this.playbackNode) return true;
    if (this.playbackWorkletState === "fallback") return false;
    if (this.playbackWorkletPromise) return this.playbackWorkletPromise;

    if (!this.supportsPlaybackWorklet(context)) {
      this.playbackWorkletState = "fallback";
      return false;
    }

    this.playbackWorkletState = "loading";
    const loading = (async (): Promise<boolean> => {
      try {
        await context.audioWorklet.addModule("./playback-worklet.js");
        if (this.audioContext !== context) return false;
        const node = new AudioWorkletNode(context, "voice-playback-ring", {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        if (
          typeof node.connect !== "function" ||
          typeof node.port?.postMessage !== "function"
        ) {
          this.playbackWorkletState = "fallback";
          return false;
        }
        const analyser = this.ensureAnalyser(context);
        node.connect(analyser);
        node.port.onmessage = (event: MessageEvent<PlaybackWorkletMessage>) => {
          this.handlePlaybackWorkletMessage(event.data);
        };
        this.playbackNode = node;
        this.playbackWorkletState = "ready";
        return true;
      } catch {
        this.playbackWorkletState = "fallback";
        this.playbackNode = null;
        return false;
      } finally {
        this.playbackWorkletPromise = null;
      }
    })();
    this.playbackWorkletPromise = loading;
    return loading;
  }

  private handlePlaybackWorkletMessage(msg: PlaybackWorkletMessage | undefined): void {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "rms" && typeof msg.rms === "number" && Number.isFinite(msg.rms)) {
      if (this.speaking) {
        this.callbacks.onLevel(Math.min(1, msg.rms * 6));
      }
      return;
    }
    if (msg.type === "chunk-started" && typeof msg.audioTimeSec === "number") {
      const ctx = this.audioContext;
      const nowCtx = ctx?.currentTime ?? msg.audioTimeSec;
      const startAtWallMs = Date.now() + (msg.audioTimeSec - nowCtx) * 1000;
      this.callbacks.onPlaybackScheduled?.({
        ...(msg.chunkId !== undefined ? { chunkId: msg.chunkId } : {}),
        ...(msg.text ? { text: msg.text } : {}),
        startedAtMs: startAtWallMs,
        durationMs: (msg.durationSec ?? 0) * 1000,
        phase: "started",
      });
      return;
    }
    if (msg.type === "chunk-ended") {
      this.workletPendingChunks = Math.max(0, this.workletPendingChunks - 1);
      return;
    }
    if (msg.type === "drained") {
      this.workletPendingChunks = 0;
      this.fillerPlaying = false;
      if (this.playing.size === 0) {
        this.setSpeaking(false);
      }
    }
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
    // Warm the playback AudioWorklet ring buffer alongside mic capture when supported.
    if (this.playbackWorkletState === "idle" && this.supportsPlaybackWorklet(context)) {
      void this.preparePlayback();
    }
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
   * Queues one sentence or streaming clause onto the shared `AudioContext` (via the
   * `AudioWorklet` circular ring buffer when ready, or `AudioBufferSourceNode` fallback) and
   * returns its exact `AudioContext.currentTime` scheduling bounds for clock-locked lip-sync.
   */
  play(
    samples: Float32Array,
    sampleRate: number,
    options: VoicePlayOptions = {},
  ): VoicePlaybackSchedule | null {
    if (samples.length === 0) return null;
    const context = this.ensureAudioContext();
    const analyser = this.ensureAnalyser(context);
    const gainScale =
      options.gainScale !== undefined && Number.isFinite(options.gainScale)
        ? Math.max(0.15, Math.min(1.25, options.gainScale))
        : 1.0;

    const abortingFiller = this.fillerPlaying && options.isFiller !== true;
    const abortFadeMs = Math.max(5, Math.min(50, options.abortFillerFadeMs ?? FILLER_ABORT_FADE_MS));

    // Path A: Playback AudioWorklet ring buffer (10 ms jitter buffer, 5 ms clickless overlap-add).
    // Keep scheduling on Path B while a fallback buffer (e.g. Sentence 1) is still playing so
    // a newly warmed worklet cannot overlap Sentence 2 on top of Sentence 1.
    if (abortingFiller && this.playbackWorkletState === "ready" && this.playbackNode && this.playing.size > 0) {
      this.fadeOutFallbackFillers(context, abortFadeMs);
      this.fallbackEndAtSec = 0;
      this.nextStartAt = context.currentTime;
    }
    const fallbackStillPlaying =
      !abortingFiller &&
      (this.playing.size > 0 || this.fallbackEndAtSec > context.currentTime + 0.005);
    if (this.playbackWorkletState === "ready" && this.playbackNode && !fallbackStillPlaying) {
      const targetRate =
        typeof context.sampleRate === "number" && context.sampleRate > 0
          ? context.sampleRate
          : sampleRate;
      const resampled = resampleMono(samples, sampleRate, targetRate);
      // Copy into an owned ArrayBuffer before transferring to the audio worklet thread.
      const transferBuf = new Float32Array(resampled.length);
      transferBuf.set(resampled);

      const durationSec = transferBuf.length / Math.max(1, targetRate);
      const nowCtxSec = context.currentTime;
      const isIdle = !this.speaking || this.nextStartAt <= nowCtxSec;
      const gapSec = abortingFiller || isIdle ? 0 : options.streaming ? 0 : 0.11;
      const overlapSec = !abortingFiller && !isIdle && options.streaming ? WORKLET_CROSSFADE_SEC : 0;
      const startAt = abortingFiller
        ? nowCtxSec
        : isIdle
          ? nowCtxSec + WORKLET_JITTER_BUFFER_SEC
          : Math.max(nowCtxSec + WORKLET_JITTER_BUFFER_SEC, this.nextStartAt + gapSec - overlapSec);
      this.nextStartAt = startAt + durationSec;

      const abortActiveFadeSamples = abortingFiller
        ? Math.round((targetRate * abortFadeMs) / 1000)
        : 0;
      const crossfadeSamples =
        !abortingFiller && options.streaming
          ? Math.round(targetRate * WORKLET_CROSSFADE_SEC)
          : 0;
      const gapSamples = Math.round(targetRate * gapSec);

      this.fillerPlaying = options.isFiller === true;
      this.workletPendingChunks += 1;

      this.playbackNode.port.postMessage(
        {
          type: "enqueue",
          samples: transferBuf,
          gainScale,
          chunkId: options.chunkId,
          text: options.text,
          gapSamples,
          crossfadeSamples,
          abortActiveFadeSamples,
          immediate: abortingFiller || options.isFiller === true,
        },
        [transferBuf.buffer],
      );

      const startAtWallMs = Date.now() + Math.max(0, (startAt - nowCtxSec) * 1000);
      this.callbacks.onPlaybackScheduled?.({
        ...(options.chunkId !== undefined ? { chunkId: options.chunkId } : {}),
        ...(options.text ? { text: options.text } : {}),
        startedAtMs: startAtWallMs,
        durationMs: durationSec * 1000,
        phase: "scheduled",
      });
      this.setSpeaking(true);

      return {
        startAtSec: startAt,
        durationSec,
        startAtWallMs,
        audioCurrentTimeSec: nowCtxSec,
      };
    }

    // Opportunistically warm the AudioWorklet for subsequent chunks without blocking this call.
    if (this.playbackWorkletState === "idle" && this.supportsPlaybackWorklet(context)) {
      void this.preparePlayback();
    }

    // Path B: Graceful AudioBufferSourceNode fallback (headless/jsdom/happy-dom or pre-worklet).
    if (abortingFiller) {
      this.fadeOutFallbackFillers(context, abortFadeMs);
      this.nextStartAt = context.currentTime;
    }

    const buffer = context.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);
    const source = context.createBufferSource();
    source.buffer = buffer;

    let gainNode: GainNode | null = null;
    if (
      (Math.abs(gainScale - 1.0) > 0.01 || options.isFiller === true) &&
      typeof context.createGain === "function"
    ) {
      gainNode = context.createGain();
      gainNode.gain.value = gainScale;
      source.connect(gainNode);
      gainNode.connect(analyser);
    } else {
      source.connect(analyser);
    }

    // Tighter seam between streaming clauses; natural short breath between full sentences.
    const gapSec = abortingFiller ? 0 : options.streaming ? 0.015 : 0.11;
    const nowCtxSec = context.currentTime;
    const startAt = abortingFiller
      ? nowCtxSec + 0.005
      : Math.max(nowCtxSec + 0.02, this.nextStartAt + gapSec);
    source.start(startAt);
    this.nextStartAt = startAt + buffer.duration;
    this.fallbackEndAtSec = Math.max(this.fallbackEndAtSec, startAt + buffer.duration);

    const entry: ActiveFallbackSource = {
      source,
      gain: gainNode,
      isFiller: options.isFiller === true,
    };
    this.playing.add(entry);
    this.fillerPlaying = options.isFiller === true;

    const startAtWallMs = Date.now() + Math.max(0, (startAt - nowCtxSec) * 1000);
    this.callbacks.onPlaybackScheduled?.({
      ...(options.chunkId !== undefined ? { chunkId: options.chunkId } : {}),
      ...(options.text ? { text: options.text } : {}),
      startedAtMs: startAtWallMs,
      durationMs: buffer.duration * 1000,
      phase: "scheduled",
    });

    source.onended = () => {
      this.playing.delete(entry);
      if (entry.isFiller && ![...this.playing].some((item) => item.isFiller)) {
        this.fillerPlaying = false;
      }
      if (this.playing.size === 0 && this.workletPendingChunks === 0) {
        this.setSpeaking(false);
      }
    };
    this.setSpeaking(true);

    return {
      startAtSec: startAt,
      durationSec: buffer.duration,
      startAtWallMs,
      audioCurrentTimeSec: nowCtxSec,
    };
  }

  private fadeOutFallbackFillers(context: AudioContext, fadeMs: number): void {
    const fadeSec = Math.max(0.005, fadeMs / 1000);
    const now = context.currentTime;
    for (const entry of [...this.playing]) {
      if (!entry.isFiller) continue;
      this.playing.delete(entry);
      entry.source.onended = null;
      try {
        if (
          entry.gain &&
          typeof entry.gain.gain.setValueAtTime === "function" &&
          typeof entry.gain.gain.linearRampToValueAtTime === "function"
        ) {
          entry.gain.gain.setValueAtTime(entry.gain.gain.value, now);
          entry.gain.gain.linearRampToValueAtTime(0.0001, now + fadeSec);
          entry.source.stop(now + fadeSec + 0.002);
        } else {
          entry.source.stop();
          entry.source.disconnect();
        }
      } catch {
        // Ignore already-stopped nodes.
      }
    }
    this.fillerPlaying = false;
    this.fallbackEndAtSec = 0;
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
  stopPlayback(fadeOutMs = 5): void {
    let appliedFadeMs = 0;
    if (this.playbackNode) {
      const sr = this.audioContext?.sampleRate || 48_000;
      const effectiveFadeMs = this.fillerPlaying ? Math.max(fadeOutMs, FILLER_ABORT_FADE_MS) : fadeOutMs;
      appliedFadeMs = Math.max(0, Math.min(50, effectiveFadeMs));
      const fadeSamples = Math.max(0, Math.round((sr * appliedFadeMs) / 1000));
      try {
        this.playbackNode.port.postMessage({ type: "clear", fadeSamples });
      } catch {
        // Ignore closed worklet ports.
      }
    }
    this.workletPendingChunks = 0;
    this.fillerPlaying = false;
    if (this.playing.size > 0) {
      for (const entry of [...this.playing]) {
        entry.source.onended = null;
        try {
          entry.source.stop();
        } catch {
          // not started yet, or already finished
        }
        try {
          entry.source.disconnect();
        } catch {
          // ignore disconnect errors on closed nodes
        }
      }
      this.playing.clear();
    }
    this.nextStartAt = 0;
    this.fallbackEndAtSec = 0;
    this.setSpeaking(false);
    this.callbacks.onPlaybackStopped?.({ at: Date.now() + appliedFadeMs });
  }

  /** Releases mic tracks, hot-plug listeners, playback sources, and the shared `AudioContext`. */
  dispose(): void {
    this.stopMic();
    this.micHotplug.dispose();
    this.stopPlayback(0);
    if (this.playbackNode) {
      this.playbackNode.port.onmessage = null;
      try {
        this.playbackNode.disconnect?.();
      } catch {
        // Ignore disconnect errors on closed worklet nodes.
      }
      this.playbackNode = null;
    }
    this.playbackWorkletState = "idle";
    this.playbackWorkletPromise = null;
    this.spatialAudio.dispose();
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
    if (speaking) {
      // In AudioWorklet mode, RMS levels stream directly from the audio thread with zero rAF overhead.
      if (this.playbackMode !== "worklet") {
        this.trackLevel();
      }
    } else {
      this.callbacks.onLevel(null);
    }
  }

  private trackLevel(): void {
    const analyser = this.analyser;
    if (!analyser || !this.speaking) return;
    // Reuse pre-allocated meter buffer (zero 60-fps Float32Array GC allocation).
    const data = this.ensureMeterBuffer(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i += 1) {
      const sample = data[i] ?? 0;
      sum += sample * sample;
    }
    // Speech sits around 0.05 to 0.2 RMS; stretch that to a full mouth range.
    this.callbacks.onLevel(Math.min(1, Math.sqrt(sum / data.length) * 6));
    if (typeof requestAnimationFrame === "function") {
      this.levelFrame = requestAnimationFrame(() => this.trackLevel());
    }
  }
}

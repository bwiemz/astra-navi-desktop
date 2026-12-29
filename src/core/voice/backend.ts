import type { ExpressiveCueFrame } from "../../shared/visemes.ts";
import type { HelperModelKey } from "../helperModels.ts";
import type { LanguageCode } from "../languages.ts";
import type { SpeechHint } from "./settledReply.ts";

export interface SpokenAudio {
  samples: Float32Array;
  sampleRate: number;
}

export interface SpokenAudioStreamChunk extends SpokenAudio {
  chunkIndex: number;
  /** Clause or phrase text covered by this chunk (when clause-aligned). */
  text?: string;
  /** True when this chunk is a raw sub-clause PCM fragment rather than a full clause. */
  partialPcm?: boolean;
  /** Optional audio-aligned expressive cues computed for this chunk. */
  cues?: ExpressiveCueFrame[];
}

export interface ProsodyHints {
  /** Multiplier on speaking rate (e.g. 0.90–1.15). */
  speedScale?: number;
  /** Multiplier on playback amplitude (e.g. 0.55 for lateNight). */
  gainScale?: number;
  /** Optional conversational mood label (e.g. `"happy"`, `"worried"`) for expressive TTS backends. */
  mood?: string;
  /** Optional natural-language delivery/style cue for expressive GPU TTS servers. */
  styleInstruction?: string;
  /** Optional local `UserVocalTone` hint for empathetic speech synthesis pacing. */
  userVocalTone?: "whisper" | "rushed" | "tired" | "upbeat" | "neutral";
  /** Optional local `CompanionState` affect hints. */
  companionMood?: string;
  companionEnergy?: "low" | "steady" | "bright";
}

/** What a voice may know about the speech a text is part of, to cut and pause it well. */
export interface SpeechContext {
  /** The same sentence goes on in the next text: no pause belongs between the two. */
  continues?: boolean;
  /** How much of her speech is made and not yet heard, in milliseconds, as of now. */
  soundAheadMs?: () => number;
  /** What tags in the text asked of its delivery, for a talker that decides which of them count. */
  hints?: readonly SpeechHint[];
  /** Ends when nobody waits for this speech any more: what is not begun by then is not made. */
  signal?: AbortSignal;
}

/** For speech gathered whole before any of it is heard: cutting its start off gains nothing. */
export const HEARD_WHOLE: SpeechContext = { soundAheadMs: () => Number.POSITIVE_INFINITY };

export type VoiceBackendKind =
  | "onnx-cpu"
  | "expressive-gpu-local"
  | "expressive-gpu-lan"
  | "full-python"
  | "light-os";

/** Something that can turn a sentence into sound. */
export interface VoiceBackend {
  /** A short name for messages, e.g. "full voice". */
  readonly label: string;
  /** Optional classification of the backing engine for telemetry and VRAM governance. */
  readonly kind?: VoiceBackendKind;
  /** True when the primary path uses GPU VRAM (local or LAN). */
  readonly isGpuBacked?: boolean;
  supports(language: LanguageCode): boolean;
  /**
   * True for a voice that knows no other letters than Latin ones. Others it would call by their
   * kind: "Chinese letter, Japanese letter, …", many seconds for one sentence.
   */
  readsOnlyLatin?(language: LanguageCode): boolean;
  /**
   * Loads whatever is needed ahead of time, so the first sentence is not delayed. With
   * `primeInference` a voice that is slower the first time it speaks also gets that over with.
   */
  warm(options?: { primeInference?: boolean }): Promise<void>;
  /** Whether it could speak at once. Only a voice that takes long to load says so. */
  isLoaded?(): boolean;
  synthesize(sentence: string, language: LanguageCode): Promise<SpokenAudio>;
  /**
   * Optional clause-by-clause or PCM-chunk streaming synthesis so the first audio starts
   * immediately without concatenating every chunk back into one buffer.
   */
  synthesizeStream?(
    sentence: string,
    language: LanguageCode,
    prosody?: ProsodyHints,
    context?: SpeechContext,
  ): AsyncIterable<SpokenAudioStreamChunk>;
  /** Frees memory. The backend loads again by itself when next used. */
  rest(): Promise<void>;
  /**
   * Frees memory only if nothing is being spoken right now. For backends that hold
   * graphics memory; one that holds none has no need of it.
   */
  restIfIdle?(): Promise<void>;
  /** Temporarily yields GPU VRAM to fullscreen games, falling back to CPU TTS when supported. */
  yieldForGame?(): Promise<void>;
  /** Restores GPU TTS eligibility once Game Mode ends. */
  resumeAfterGame?(): void;
  /** Frees memory for good; the backend must not be used afterwards. */
  dispose(): Promise<void>;
  /**
   * The helper models this voice reads that are neither on this computer nor allowed to be
   * downloaded. While there are any it cannot speak; nothing is fetched to find out.
   */
  modelsMissing?(): readonly HelperModelKey[];
}

import { resampleLinear, VOICE_SAMPLE_RATE } from "../voiceWav.ts";

/**
 * Sound a voice satellite sent to be turned into words, made into what the speech model
 * takes: one channel at 16 kHz. Checked before the model is asked, so sound it cannot read is
 * refused with the reason and nothing is loaded for it.
 */

/** How a satellite says its sound is laid out (a Wyoming `audio-start`). */
export interface HeardAudioFormat {
  rate: number;
  /** Bytes per sample. Only 2 (16-bit) is read. */
  width: number;
  channels: number;
}

/** The longest stretch heard in one go. A spoken request is a few seconds. */
export const MAX_HEARD_SECONDS = 60;
/** Under 50 ms there is no word to hear: answered with no words, and the model is not asked. */
export const MIN_HEARD_SAMPLES = VOICE_SAMPLE_RATE / 20;
/** How many stretches may wait behind the one being heard; one more is turned away. */
export const MAX_WAITING_TO_BE_HEARD = 4;

/**
 * 16-bit little-endian PCM as samples in [-1, 1], one channel, 16 kHz. Throws, in words a
 * satellite's owner can act on, for sound that is not 16-bit, has an unusable rate or channel
 * count, or runs longer than `MAX_HEARD_SECONDS`.
 */
export function pcm16leTo16kMono(pcm: Buffer, format: HeardAudioFormat): Float32Array {
  const { rate, width, channels } = format;
  if (width !== 2) {
    throw new Error(
      `She hears 16-bit sound only; this was ${Number.isFinite(width) ? width * 8 : "unknown"}-bit.`,
    );
  }
  if (!Number.isInteger(channels) || channels < 1 || channels > 8) {
    throw new Error("That sound has a channel count she cannot hear (1 to 8 are heard).");
  }
  if (!Number.isFinite(rate) || rate < 8_000 || rate > 192_000) {
    throw new Error("That sound has a sample rate she cannot hear (8 kHz to 192 kHz are heard).");
  }
  const frames = Math.floor(pcm.length / (2 * channels));
  if (frames / rate > MAX_HEARD_SECONDS) {
    throw new Error(`That was longer than the ${MAX_HEARD_SECONDS} seconds she hears in one go.`);
  }
  const mono = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels; ch += 1) {
      sum += pcm.readInt16LE((frame * channels + ch) * 2) / 32768;
    }
    mono[frame] = sum / channels;
  }
  return resampleLinear(mono, rate, VOICE_SAMPLE_RATE);
}

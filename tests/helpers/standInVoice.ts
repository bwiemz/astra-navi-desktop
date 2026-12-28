import type { KokoroLikeEngine } from "../../src/core/voice/onnxVoice.ts";

/**
 * A stand-in for the Kokoro voice model, given to `AstraDaemon` as
 * `voiceOverrides.loadEngine` (the seam `OnnxVoice` has for its engine): no model file is
 * read and nothing is fetched. It counts loads and frees, records what it was asked to say,
 * and answers every clause with the same known ramp of samples.
 */

export const STAND_IN_SAMPLE_RATE = 24_000;

export interface StandInVoice {
  /** How many times the model was asked for. */
  loads: number;
  /** How many times a loaded model was freed. */
  disposed: number;
  said: { text: string; voice: string; speed: number | undefined }[];
  loadEngine: (cacheDir: string) => Promise<KokoroLikeEngine>;
}

/** The sound the stand-in makes for one clause: a ramp, so every sample's place is known. */
function standInSample(index: number): number {
  return ((index % 256) - 128) / 128;
}

/** That ramp as the 16-bit PCM it must arrive as, worked out here and not by the code under test. */
export function standInPcm(samples: number, clauses = 1): Buffer {
  const out = Buffer.alloc(samples * clauses * 2);
  for (let clause = 0; clause < clauses; clause += 1) {
    for (let i = 0; i < samples; i += 1) {
      const step = (i % 256) - 128;
      const value = step < 0 ? step * 256 : Math.round((step / 128) * 32767);
      out.writeInt16LE(value, (clause * samples + i) * 2);
    }
  }
  return out;
}

/** Stands in for the Kokoro model: counts loads and frees, and records what it was asked to say. */
export function standInVoice(
  options: {
    samplesPerClause?: number;
    /** Skip the ramp fill so large cap-check buffers avoid pitch autocorrelation overhead. */
    silent?: boolean;
    /** Each clause waits for this before it is "spoken". */
    gate?: Promise<void>;
    /** The clause with this text waits for this before it is "spoken". */
    gates?: Record<string, Promise<void>>;
    onSaid?: () => void;
  } = {},
): StandInVoice {
  const samplesPerClause = options.samplesPerClause ?? 12_000;
  const stand: StandInVoice = {
    loads: 0,
    disposed: 0,
    said: [],
    loadEngine: () => {
      stand.loads += 1;
      return Promise.resolve({
        dispose: () => {
          stand.disposed += 1;
        },
        generate: async (text, opts) => {
          stand.said.push({ text, voice: opts.voice, speed: opts.speed });
          await options.gate;
          await options.gates?.[text];
          const audio = new Float32Array(samplesPerClause);
          if (options.silent !== true) {
            for (let i = 0; i < audio.length; i += 1) audio[i] = standInSample(i);
          }
          options.onSaid?.();
          return { audio, sampling_rate: STAND_IN_SAMPLE_RATE };
        },
      });
    },
  };
  return stand;
}

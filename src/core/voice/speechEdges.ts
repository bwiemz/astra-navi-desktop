/**
 * Kokoro puts about 0.3 s of near-silence before each clip and about 0.5 s after it, whatever the
 * text. Clause by clause, the first is time he waits for her first word and both together are a
 * hole of 0.8 s in the middle of a sentence. This takes the silence down to a margin of our
 * choosing, and the pause between two clauses follows the punctuation between them.
 */

/** How long the levels below are measured over: short enough to find an "f", long enough to be steady. */
const WINDOW_MS = 10;
/** A sample this loud is sound, whatever is around it (-60 dBFS). */
const LOUD_SAMPLE = 1e-3;
/**
 * A window counts as sound once it stands this far out of the clip's own background, within
 * these bounds (-76 and -69 dBFS). Soft consonants and breaths are far quieter than any sample of
 * a vowel but steady, so they show in a window's level where a single sample would not.
 */
const OVER_BACKGROUND = 4;
const LEAST_LEVEL = 1.5e-4;
const MOST_LEVEL = 3.5e-4;
/** A voice whose loudest sample is under this is a quiet one: the limits above go down with it. */
const FULL_VOICE_PEAK = 0.25;
/** Kept before the first sound, so its onset has room. */
const LEAD_MS = 40;
const FADE_IN_MS = 5;
const FADE_OUT_MS = 10;

/** Pauses kept after the last sound, at her normal speed. */
export const SENTENCE_PAUSE_MS = 320;
export const CLAUSE_PAUSE_MS = 140;
/** After a last piece whose text has no punctuation to go by ("It is 5 pm"). */
export const UNMARKED_PAUSE_MS = 220;
/** Where a sentence was cut only to be heard sooner: no pause belongs there. */
export const NO_PAUSE_MS = 40;

const CLOSING = `["'”’»)\\]*_」』）]*`;
const SENTENCE_END = new RegExp(`[.!?…。！？]${CLOSING}$`);
const CLAUSE_END = new RegExp(`[,;:—–、，；：]${CLOSING}$`);

/** The pause that belongs after `text`. `continues`: the same sentence goes on after it. */
export function pauseAfterMs(text: string, continues: boolean): number {
  const said = text.trimEnd();
  if (SENTENCE_END.test(said)) return SENTENCE_PAUSE_MS;
  if (CLAUSE_END.test(said)) return CLAUSE_PAUSE_MS;
  return continues ? NO_PAUSE_MS : UNMARKED_PAUSE_MS;
}

/** The first and one past the last sample of the sound in a clip, or null when it holds none. */
function soundIn(samples: Float32Array, sampleRate: number): { from: number; to: number } | null {
  const size = Math.max(1, Math.round((sampleRate * WINDOW_MS) / 1000));
  const count = Math.ceil(samples.length / size);
  const levels = new Float32Array(count);
  const peaks = new Float32Array(count);
  let peak = 0;
  for (let w = 0; w < count; w += 1) {
    const end = Math.min(samples.length, (w + 1) * size);
    let sum = 0;
    let top = 0;
    for (let i = w * size; i < end; i += 1) {
      const value = samples[i] ?? 0;
      sum += value * value;
      const loud = Math.abs(value);
      if (loud > top) top = loud;
    }
    levels[w] = Math.sqrt(sum / (end - w * size));
    peaks[w] = top;
    if (top > peak) peak = top;
  }
  if (!(peak > 0) || !Number.isFinite(peak)) return null;
  const quietVoice = Math.min(1, peak / FULL_VOICE_PEAK);
  // The tenth quietest window: well inside the 80 or so that are silence.
  const background = levels.slice().sort()[Math.min(9, Math.floor(count / 10))] ?? 0;
  const level =
    quietVoice * Math.min(MOST_LEVEL, Math.max(LEAST_LEVEL, OVER_BACKGROUND * background));
  const isSound = (w: number): boolean =>
    (levels[w] ?? 0) >= level || (peaks[w] ?? 0) >= LOUD_SAMPLE * quietVoice;
  let first = 0;
  while (first < count && !isSound(first)) first += 1;
  if (first === count) return null;
  let last = count - 1;
  while (last > first && !isSound(last)) last -= 1;
  return { from: first * size, to: Math.min(samples.length, (last + 1) * size) };
}

/**
 * The clip without the silence around its sound, but for a short lead and `pauseMs` after it. The
 * sound itself is not touched: only silence is cut, and only what is kept of it is faded. A
 * clip with less silence than that, or with no sound at all, comes back as it is.
 */
export function trimSilence(
  samples: Float32Array,
  sampleRate: number,
  pauseMs: number,
): Float32Array {
  if (samples.length === 0 || !(sampleRate > 0) || !(pauseMs >= 0)) return samples;
  const sound = soundIn(samples, sampleRate);
  if (!sound) return samples;
  const ms = sampleRate / 1000;
  const from = Math.max(0, sound.from - Math.round(LEAD_MS * ms));
  const to = Math.min(samples.length, sound.to + Math.round(pauseMs * ms));
  if (from === 0 && to === samples.length) return samples;
  // A copy: a view would carry the whole clip along wherever it is sent.
  const out = samples.slice(from, to);
  const fadeIn = from === 0 ? 0 : Math.min(sound.from - from, Math.round(FADE_IN_MS * ms));
  for (let i = 0; i < fadeIn; i += 1) out[i] = (out[i] ?? 0) * (i / fadeIn);
  const fadeOut = to === samples.length ? 0 : Math.min(to - sound.to, Math.round(FADE_OUT_MS * ms));
  for (let i = 0; i < fadeOut; i += 1) {
    const at = out.length - 1 - i;
    out[at] = (out[at] ?? 0) * (i / fadeOut);
  }
  return out;
}

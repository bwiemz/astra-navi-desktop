/** Silence around a clip goes, sound never does, and the pause follows the punctuation. */
import { describe, expect, it } from "vitest";
import {
  CLAUSE_PAUSE_MS,
  NO_PAUSE_MS,
  SENTENCE_PAUSE_MS,
  UNMARKED_PAUSE_MS,
  pauseAfterMs,
  trimSilence,
} from "../src/core/voice/speechEdges.ts";

const RATE = 24_000;
const ms = (count: number): number => Math.round((count * RATE) / 1000);

/** The same noise every run. */
function noise(seed: number): () => number {
  let state = seed;
  const next = (): number => (state = (state * 16_807) % 2_147_483_647) / 2_147_483_647;
  return () => Math.sqrt(-2 * Math.log(next() + 1e-12)) * Math.cos(2 * Math.PI * next());
}

interface Part {
  ms: number;
  /** Level of a hiss, in dBFS: a soft consonant or a breath. */
  hissDb?: number;
  /** Peak of a tone: a vowel. */
  tone?: number;
}

/** A clip as Kokoro gives it: 319 ms and 476 ms of its own faint background around `parts`. */
function clip(parts: Part[], background = 3e-5): { samples: Float32Array; from: number; to: number } {
  const random = noise(7);
  const from = ms(319);
  const to = from + parts.reduce((sum, part) => sum + ms(part.ms), 0);
  const samples = new Float32Array(to + ms(476));
  for (let i = 0; i < samples.length; i += 1) samples[i] = random() * background;
  let at = from;
  for (const part of parts) {
    const level = part.hissDb === undefined ? 0 : 10 ** (part.hissDb / 20);
    for (let i = 0; i < ms(part.ms); i += 1, at += 1) {
      samples[at] = (samples[at] ?? 0) + random() * level + (part.tone ?? 0) * Math.sin(i * 0.05);
    }
  }
  return { samples, from, to };
}

/** Where `out` was cut from `whole`, found by a run of samples both hold untouched. */
function placeOf(out: Float32Array, whole: Float32Array): { from: number; to: number } {
  const probe = Math.floor(out.length / 2);
  for (let start = 0; start + out.length <= whole.length; start += 1) {
    if ([0, 1, 2, 3].every((i) => out[probe + i] === whole[start + probe + i])) {
      return { from: start, to: start + out.length };
    }
  }
  throw new Error("the clip was changed in the middle");
}

describe("trimSilence", () => {
  it("leaves a short lead and the pause asked for around the sound", () => {
    const { samples, from, to } = clip([{ ms: 600, tone: 0.3 }]);
    const out = trimSilence(samples, RATE, 140);
    const kept = placeOf(out, samples);
    expect((from - kept.from) / ms(1)).toBeGreaterThanOrEqual(40);
    expect((from - kept.from) / ms(1)).toBeLessThanOrEqual(50);
    expect((kept.to - to) / ms(1)).toBeGreaterThanOrEqual(140);
    expect((kept.to - to) / ms(1)).toBeLessThanOrEqual(150);
  });

  // An "f" or "h" that starts or ends a clause is 40 dB and more under the vowel beside it.
  for (const hissDb of [-50, -55, -60, -62, -66, -68, -70]) {
    for (const background of [1e-5, 3e-5, 1e-4]) {
      it(`keeps a soft consonant of ${hissDb} dBFS whole over a background of ${background}`, () => {
        const { samples, from, to } = clip(
          [
            { ms: 80, hissDb },
            { ms: 500, tone: 0.3 },
            { ms: 80, hissDb },
          ],
          background,
        );
        const kept = placeOf(trimSilence(samples, RATE, 40), samples);
        expect(kept.from).toBeLessThan(from);
        expect(kept.to).toBeGreaterThan(to);
      });
    }
  }

  it("keeps a breath that stands apart from the words, and the silence between them", () => {
    const { samples, from, to } = clip([
      { ms: 200, hissDb: -64 },
      { ms: 250 },
      { ms: 500, tone: 0.3 },
      { ms: 220 },
      { ms: 180, hissDb: -64 },
    ]);
    const kept = placeOf(trimSilence(samples, RATE, 40), samples);
    expect(kept.from).toBeLessThan(from);
    expect(kept.to).toBeGreaterThan(to);
  });

  it("keeps the soft consonants of a voice that is quiet altogether", () => {
    const { samples, from, to } = clip(
      [
        { ms: 100, hissDb: -74 },
        { ms: 500, tone: 0.02 },
        { ms: 100, hissDb: -74 },
      ],
      1e-5,
    );
    const kept = placeOf(trimSilence(samples, RATE, 40), samples);
    expect(kept.from).toBeLessThan(from);
    expect(kept.to).toBeGreaterThan(to);
  });

  it("fades only what it keeps of the silence, so the cut is not heard", () => {
    const { samples, from, to } = clip([{ ms: 400, tone: 0.3 }], 1e-4);
    const out = trimSilence(samples, RATE, 60);
    const kept = placeOf(out, samples);
    expect(Math.abs(out[0] ?? 1)).toBe(0);
    expect(Math.abs(out[out.length - 1] ?? 1)).toBeLessThan(1e-6);
    expect([...out.subarray(from - kept.from, to - kept.from)]).toEqual([
      ...samples.subarray(from, to),
    ]);
  });

  it("gives back a clip of its own, not a window into the whole one", () => {
    const { samples } = clip([{ ms: 300, tone: 0.3 }]);
    const out = trimSilence(samples, RATE, 40);
    expect(out.buffer).not.toBe(samples.buffer);
    expect(out.buffer.byteLength).toBe(out.byteLength);
  });

  it("changes nothing where there is nothing to cut", () => {
    const loud = Float32Array.from({ length: 4_800 }, (_, i) => 0.3 * Math.sin(i * 0.05));
    expect(trimSilence(loud, RATE, 40)).toBe(loud);
    const silent = new Float32Array(4_800);
    expect(trimSilence(silent, RATE, 40)).toBe(silent);
    const nothing = new Float32Array(0);
    expect(trimSilence(nothing, RATE, 40)).toBe(nothing);
    const broken = new Float32Array(4_800).fill(Number.NaN);
    expect(trimSilence(broken, RATE, 40)).toBe(broken);
    const { samples } = clip([{ ms: 300 }, { ms: 300, tone: 0.3 }, { ms: 500 }]);
    expect(trimSilence(samples, RATE, Number.NaN)).toBe(samples);
  });
});

describe("pauseAfterMs", () => {
  it("is longest after a sentence, whatever closes it", () => {
    for (const text of ["Done.", "Really?", 'She said "done."', "(See above.)", "*done.*", "好的。", "Well…"]) {
      expect(pauseAfterMs(text, true), text).toBe(SENTENCE_PAUSE_MS);
      expect(pauseAfterMs(text, false), text).toBe(SENTENCE_PAUSE_MS);
    }
  });

  it("is short after a comma, a colon or a dash, also when more follows", () => {
    for (const text of ["First,", "Note:", "one —", "そして、", "(one, two),"]) {
      expect(pauseAfterMs(text, true), text).toBe(CLAUSE_PAUSE_MS);
    }
  });

  it("is a full pause after an end without punctuation, and none inside a sentence", () => {
    for (const text of ["It is 5 pm", "two (or three)", "*done*"]) {
      expect(pauseAfterMs(text, false), text).toBe(UNMARKED_PAUSE_MS);
      expect(pauseAfterMs(text, true), text).toBe(NO_PAUSE_MS);
    }
  });
});

import { correctTranscript, type VocabularyEntry } from "../src/core/vocabulary.ts";

/**
 * Turns one eval message into what the brain is given. A "voice:" message is spoken, and
 * the words he taught her are put right in it the way the voice path does; the raw words
 * are kept as `heardRaw`. A typed message is never corrected.
 */
export function spokenTurn(
  text: string,
  vocabulary?: readonly VocabularyEntry[],
): { text: string; spoken: boolean; heardRaw?: string } {
  if (!text.startsWith("voice:")) return { text, spoken: false };
  const heard = text.slice("voice:".length);
  if (!vocabulary || vocabulary.length === 0) return { text: heard, spoken: true };
  const fixed = correctTranscript(heard, vocabulary);
  return fixed.changed
    ? { text: fixed.text, spoken: true, heardRaw: heard }
    : { text: heard, spoken: true };
}

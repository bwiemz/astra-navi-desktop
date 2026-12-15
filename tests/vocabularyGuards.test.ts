import { describe, expect, it } from "vitest";
import { MAX_VOCABULARY_ENTRIES, type VocabularyEntry } from "../src/core/vocabulary.ts";
import { vocabularyRefusal, type VocabularyCandidate } from "../src/core/vocabularyGuards.ts";

const names = { herName: "Astra", otherNames: ["Computer"] };
const STOP = "That's one of her stop words; it always keeps its meaning.";
const COMMAND = "That's one of her voice commands; it always keeps its meaning.";

function entry(term: string, heardAs: string[], id = term): VocabularyEntry {
  return { id, term, heardAs, addedBy: "settings", addedAt: "2026-12-15T00:00:00.000Z" };
}
const refusal = (c: VocabularyCandidate, existing: VocabularyEntry[] = []): string | null =>
  vocabularyRefusal(c, existing, names);

describe("vocabularyRefusal", () => {
  it("lets a plain entry through, and a form that only contains a stop word", () => {
    expect(refusal({ term: "NSL", heardAs: ["en es el"], sayAs: "N S L" })).toBeNull();
    expect(refusal({ term: "NSL", heardAs: ["en es el stop"] })).toBeNull();
  });

  it("refuses a heard-as already used by another entry", () => {
    expect(
      refusal({ term: "Kira", heardAs: ["Kyra"] }, [entry("Kyra B", ["kyra"])]),
    ).not.toBeNull();
  });

  it("refuses a heard-as equal to its own term, any case", () => {
    expect(refusal({ term: "Kira", heardAs: ["KIRA"] })).not.toBeNull();
  });

  it("refuses chains in both directions", () => {
    const existing = [entry("Kira", ["keera"])];
    expect(refusal({ term: "keera", heardAs: ["queer a"] }, existing)).not.toBeNull();
    expect(refusal({ term: "Zed", heardAs: ["Kira"] }, existing)).not.toBeNull();
  });

  it("refuses stop words with the stop-word reason", () => {
    expect(refusal({ term: "Halt", heardAs: ["stop"] })).toBe(STOP);
    expect(refusal({ term: "Halt", heardAs: ["be quiet"] })).toBe(STOP);
    expect(refusal({ term: "Halt", heardAs: ["shh"] })).toBe(STOP);
    expect(refusal({ term: "Halt", heardAs: ["stop everything"] })).toBe(STOP);
    expect(refusal({ term: "Halt", heardAs: ["hands off"] })).toBe(STOP);
    expect(refusal({ term: "stop", heardAs: ["halt"] })).toBe(STOP);
  });

  it("refuses a speech phrase and other fast commands", () => {
    expect(refusal({ term: "Halt", heardAs: ["stop reading"] })).toBe(STOP);
    expect(refusal({ term: "Fox", heardAs: ["open firefox"] })).toBe(COMMAND);
  });

  it("refuses her name and her other names as whole words, any case", () => {
    expect(refusal({ term: "Hi", heardAs: ["hey astra"] })).not.toBeNull();
    expect(refusal({ term: "COMPUTER", heardAs: ["x"] })).not.toBeNull();
    expect(refusal({ term: "Astrawberry", heardAs: ["straw"] })).toBeNull();
  });

  it("skips the name check when she has no name", () => {
    expect(
      vocabularyRefusal({ term: "Hi", heardAs: ["hey"] }, [], { herName: "", otherNames: [] }),
    ).toBeNull();
  });

  it("refuses a 201st entry and a field over its limit", () => {
    const full = Array.from({ length: MAX_VOCABULARY_ENTRIES }, (_, i) =>
      entry(`T${i}`, [`h${i}x`]),
    );
    expect(refusal({ term: "More", heardAs: ["mor"] }, full)).not.toBeNull();
    expect(refusal({ term: "x".repeat(41), heardAs: ["a"] })).not.toBeNull();
    expect(refusal({ term: "A", heardAs: ["a1", "a2", "a3", "a4", "a5", "a6"] })).not.toBeNull();
    expect(refusal({ term: "A", heardAs: ["b"], sayAs: "s".repeat(61) })).not.toBeNull();
  });

  it("refuses web addresses in the term or say-as", () => {
    expect(refusal({ term: "https://intranet.example/x", heardAs: ["intra"] })).not.toBeNull();
    expect(refusal({ term: "ftp://x", heardAs: ["eff"] })).not.toBeNull();
    expect(refusal({ term: "Site", heardAs: ["sight"], sayAs: "see http://x" })).not.toBeNull();
  });

  it("trims before checking", () => {
    expect(refusal({ term: "  Halt ", heardAs: ["  stop "] })).toBe(STOP);
  });
});

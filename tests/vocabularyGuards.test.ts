import { describe, expect, it } from "vitest";
import { MAX_VOCABULARY_ENTRIES, type VocabularyEntry } from "../src/core/vocabulary.ts";
import { vocabularyRefusal, type VocabularyCandidate } from "../src/core/vocabularyGuards.ts";
import { herFullName } from "../src/shared/interruptionPhrases.ts";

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

  const TAKEN = "That sound already belongs to another word.";
  const CHAIN_A = (a: string, b: string): string =>
    `"${a}" is already a way "${b}" sounds. Words can't lead to each other.`;
  const NAME = "That holds her name. Leave her name out.";

  it("refuses a heard-as already used by another entry, even with different spacing or case", () => {
    expect(refusal({ term: "Kira", heardAs: ["Kyra"] }, [entry("Kyra B", ["kyra"])])).toBe(TAKEN);
    expect(refusal({ term: "NSL", heardAs: ["en  es el"] }, [entry("N", ["en es el"])])).toBe(
      TAKEN,
    );
  });

  it("refuses a heard-as equal to its own term, any case or spacing", () => {
    const own = "A way it sounds can't be the same as the word itself.";
    expect(refusal({ term: "Kira", heardAs: ["KIRA"] })).toBe(own);
    expect(refusal({ term: "en es el", heardAs: ["EN  es el"] })).toBe(own);
  });

  it("refuses chains in both directions", () => {
    const existing = [entry("Kira", ["keera"])];
    expect(refusal({ term: "keera", heardAs: ["queer a"] }, existing)).toBe(
      CHAIN_A("keera", "Kira"),
    );
    expect(refusal({ term: "Zed", heardAs: ["Kira"] }, existing)).toBe(
      `"Kira" is already a word she knows. Words can't lead to each other.`,
    );
  });

  it("refuses stop words with the stop-word reason", () => {
    expect(refusal({ term: "Halt", heardAs: ["stop"] })).toBe(STOP);
    expect(refusal({ term: "Halt", heardAs: ["be quiet"] })).toBe(STOP);
    expect(refusal({ term: "Halt", heardAs: ["shh"] })).toBe(STOP);
    expect(refusal({ term: "Halt", heardAs: ["mute"] })).toBe(STOP);
    expect(refusal({ term: "Halt", heardAs: ["stop everything"] })).toBe(STOP);
    expect(refusal({ term: "Halt", heardAs: ["hands off"] })).toBe(STOP);
    expect(refusal({ term: "stop", heardAs: ["halt"] })).toBe(STOP);
  });

  it("refuses a speech phrase and other fast commands", () => {
    expect(refusal({ term: "Halt", heardAs: ["stop reading"] })).toBe(STOP);
    expect(refusal({ term: "Fox", heardAs: ["open firefox"] })).toBe(COMMAND);
  });

  // His marks' commands ("these two", 8A) are fast commands: taught, one would drop his real one.
  it("refuses his marks' commands as a form or a say-as, and keeps a bare label", () => {
    const marks = ["mark this", "mark that as B", "forget A", "clear both", "clear these two"];
    for (const words of [...marks, "re-anchor both", "reanchor A"]) {
      expect(refusal({ term: "Zed", heardAs: [words] })).toBe(COMMAND);
    }
    expect(refusal({ term: "Zed", heardAs: ["zed ex"], sayAs: "forget B" })).toBe(COMMAND);
    expect(refusal({ term: "Ay", heardAs: ["a"] })).toBeNull();
  });

  // The Listen window drops his words when they are a whole form of the word she says, say-as
  // included: a command as a say-as would drop his real command said just after Listen.
  it("refuses a say-as that is a stop word or a voice command, and keeps a plain one", () => {
    expect(refusal({ term: "NSL", heardAs: ["en es el"], sayAs: "stop talking" })).toBe(STOP);
    expect(refusal({ term: "Fox", heardAs: ["fox ex"], sayAs: "open firefox" })).toBe(COMMAND);
    expect(refusal({ term: "NSL", heardAs: ["en es el"], sayAs: "N S L" })).toBeNull();
  });

  it("refuses her name and her other names as whole words, any case", () => {
    expect(refusal({ term: "Hi", heardAs: ["hey astra"] })).toBe(NAME);
    expect(refusal({ term: "COMPUTER", heardAs: ["x"] })).toBe(NAME);
    expect(refusal({ term: "Hi", heardAs: ["ok computer"] })).toBe(NAME);
    expect(refusal({ term: "Astrawberry", heardAs: ["straw"] })).toBeNull();
  });

  it("skips the name check when she has no name", () => {
    expect(
      vocabularyRefusal({ term: "Hi", heardAs: ["hey"] }, [], { herName: "", otherNames: [] }),
    ).toBeNull();
  });

  // The callers pass her name as the voice gates read it: "Astra Navi" when none is set.
  it("with a default character, refuses her name as heard-as, term or say-as", () => {
    const astra = { herName: herFullName({ displayName: "" }), otherNames: [] };
    expect(vocabularyRefusal({ term: "Hello", heardAs: ["astra"] }, [], astra)).toBe(NAME);
    expect(vocabularyRefusal({ term: "Astra", heardAs: ["astro"] }, [], astra)).toBe(NAME);
    expect(
      vocabularyRefusal({ term: "NSL", heardAs: ["en es el"], sayAs: "Astra" }, [], astra),
    ).toBe(NAME);
  });

  // Her wake gate answers to her built-in names whatever she is called, and to her name whole.
  const kira = {
    herName: herFullName({ displayName: "Kira Moon" }),
    otherNames: [],
    wakeName: "Kira Moon",
  };

  it('with her name "Kira Moon", refuses "kira", "Kira Moon" and a plain word gets through', () => {
    expect(vocabularyRefusal({ term: "Hello", heardAs: ["kira"] }, [], kira)).toBe(NAME);
    expect(vocabularyRefusal({ term: "Hello", heardAs: ["kira moon"] }, [], kira)).toBe(NAME);
    expect(vocabularyRefusal({ term: "Nova", heardAs: ["no va"] }, [], kira)).toBeNull();
  });

  it("refuses a form that opens with a name her wake gate answers to, whatever her name", () => {
    expect(vocabularyRefusal({ term: "Hello", heardAs: ["astra"] }, [], kira)).toBe(NAME);
    expect(vocabularyRefusal({ term: "Astra", heardAs: ["astro"] }, [], kira)).toBe(NAME);
    expect(vocabularyRefusal({ term: "Navi", heardAs: ["astro navi"] }, [], kira)).toBe(NAME);
    expect(vocabularyRefusal({ term: "Hello", heardAs: ["アストラ"] }, [], kira)).toBe(NAME);
    expect(vocabularyRefusal({ term: "NSL", heardAs: ["en es el"], sayAs: "星航" }, [], kira)).toBe(
      NAME,
    );
    // Only the letters of a name, inside another word, are no name.
    expect(vocabularyRefusal({ term: "Astral", heardAs: ["astrel"] }, [], kira)).toBeNull();
  });

  // The Listen window drops his words when they are a whole form: a read-back ask or a timer
  // edit as a form would drop his real one said just after Listen.
  it("refuses a read-back ask or a timer edit as a form or a say-as", () => {
    expect(refusal({ term: "Komand", heardAs: ["read me the exact command"] })).toBe(COMMAND);
    expect(refusal({ term: "Err", heardAs: ["er"], sayAs: "read me the error" })).toBe(COMMAND);
    expect(refusal({ term: "Fiftene", heardAs: ["make that fifteen"] })).toBe(COMMAND);
    expect(
      refusal({ term: "Fiftene", heardAs: ["fifty knee"], sayAs: "fifteen minutes instead" }),
    ).toBe(COMMAND);
    // The bare words are no command.
    expect(refusal({ term: "Komand", heardAs: ["command"] })).toBeNull();
    expect(refusal({ term: "Fiftene", heardAs: ["fifteen"] })).toBeNull();
  });

  it("refuses a 201st entry", () => {
    const full = Array.from({ length: MAX_VOCABULARY_ENTRIES }, (_, i) =>
      entry(`T${i}`, [`h${i}x`]),
    );
    expect(refusal({ term: "More", heardAs: ["mor"] }, full)).toBe(
      `She can know ${MAX_VOCABULARY_ENTRIES} words. Forget one first.`,
    );
  });

  it("gives one short reason for each limit", () => {
    expect(refusal({ term: "x".repeat(41), heardAs: ["a"] })).toBe(
      "Keep the word to 40 letters or fewer.",
    );
    const heard = "Give up to 5 ways it's heard, each 40 letters or fewer.";
    expect(refusal({ term: "A", heardAs: ["a1", "a2", "a3", "a4", "a5", "a6"] })).toBe(heard);
    expect(refusal({ term: "A", heardAs: ["h".repeat(41)] })).toBe(heard);
    expect(refusal({ term: "A", heardAs: ["b"], sayAs: "s".repeat(61) })).toBe(
      "Keep how it's said to 60 letters or fewer.",
    );
    const hidden = "Line breaks and hidden characters can't be used.";
    expect(refusal({ term: "A\nB", heardAs: ["ab"] })).toBe(hidden);
    expect(refusal({ term: "A", heardAs: ["a\u2028b"] })).toBe(hidden);
  });

  it("lets a 40-character term pass and refuses 41", () => {
    expect(refusal({ term: "x".repeat(40), heardAs: ["a"] })).toBeNull();
    expect(refusal({ term: "x".repeat(41), heardAs: ["a"] })).toBe(
      "Keep the word to 40 letters or fewer.",
    );
  });

  it("treats a say-as of only blanks as none", () => {
    expect(refusal({ term: "NSL", heardAs: ["en es el"], sayAs: "   " })).toBeNull();
  });

  it("refuses web addresses in the term or say-as", () => {
    const web = "Web addresses can't be taught; use a plain word.";
    expect(refusal({ term: "https://intranet.example/x", heardAs: ["intra"] })).toBe(web);
    expect(refusal({ term: "ftp://x", heardAs: ["eff"] })).toBe(web);
    expect(refusal({ term: "Site", heardAs: ["sight"], sayAs: "see http://x" })).toBe(web);
  });

  it("trims before checking", () => {
    expect(refusal({ term: "  Halt ", heardAs: ["  stop "] })).toBe(STOP);
  });
});

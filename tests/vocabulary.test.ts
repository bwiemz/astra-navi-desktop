import { describe, expect, it } from "vitest";
import {
  MAX_VOCABULARY_ENTRIES,
  VocabularyEntrySchema,
  correctTranscript,
  sayAsFor,
  type VocabularyEntry,
} from "../src/core/vocabulary.ts";

function entry(over: Partial<VocabularyEntry>): VocabularyEntry {
  return {
    id: "x",
    term: "T",
    heardAs: ["t"],
    addedBy: "settings",
    addedAt: "2026-12-15T00:00:00Z",
    ...over,
  };
}

const nsl = entry({ id: "1", term: "NSL", heardAs: ["en es el"], sayAs: "N S L" });

describe("correctTranscript", () => {
  it("replaces a heard-as form with the term as spelled", () => {
    const r = correctTranscript("what's open on en es el?", [nsl]);
    expect(r).toEqual({ text: "what's open on NSL?", changed: true, hits: [nsl] });
    expect(correctTranscript("En es el.", [nsl]).text).toBe("NSL.");
    expect(correctTranscript("EN ES EL, right?", [nsl]).text).toBe("NSL, right?");
  });

  it("does not match across hyphens", () => {
    expect(correctTranscript("en-es-el", [nsl]).changed).toBe(false);
  });

  it("corrects every occurrence once, without a second pass", () => {
    expect(correctTranscript("en es el en es el", [nsl]).text).toBe("NSL NSL");
  });

  it("matches whole words only", () => {
    const e = entry({ term: "Nsl", heardAs: ["nsl"] });
    expect(correctTranscript("unslotted", [e]).text).toBe("unslotted");
  });

  it("treats symbols in a form literally and does not match a longer run", () => {
    const c = entry({ term: "C plus", heardAs: ["c++"] });
    expect(correctTranscript("I like c++ code", [c]).text).toBe("I like C plus code");
    expect(correctTranscript("I like c+++ code", [c]).text).toBe("I like c+++ code");
    const n = entry({ term: "Node", heardAs: ["node.js"] });
    expect(correctTranscript("nodexjs", [n]).text).toBe("nodexjs");
    expect(correctTranscript("node.js", [n]).text).toBe("Node");
  });

  it("prefers the longest form", () => {
    const short = entry({ id: "a", term: "NS", heardAs: ["en es"] });
    const long = entry({ id: "b", term: "NSL", heardAs: ["en es el"] });
    expect(correctTranscript("en es el", [short, long]).text).toBe("NSL");
    expect(correctTranscript("en es el", [long, short]).text).toBe("NSL");
  });

  it("allows runs of whitespace between words", () => {
    expect(correctTranscript("en  es   el", [nsl]).text).toBe("NSL");
  });

  it("Japanese: whole segments only", () => {
    const e = entry({ term: "トウキョウ", heardAs: ["東京"] });
    expect(correctTranscript("東京に行く", [e]).text).toBe("トウキョウに行く");
    const part = entry({ term: "X", heardAs: ["東"] });
    expect(correctTranscript("東京に行く", [part]).changed).toBe(false);
  });

  it("Chinese: follows the segmenter's boundaries", () => {
    const e = entry({ term: "Beijing", heardAs: ["北京"] });
    expect(correctTranscript("我去北京", [e], "zh").text).toBe("我去Beijing");
    const seg = [...new Intl.Segmenter("zh", { granularity: "word" }).segment("北京大学")].map(
      (s) => s.segment,
    );
    const expected = seg[0] === "北京" ? "Beijing大学" : "北京大学";
    expect(correctTranscript("北京大学", [e], "zh").text).toBe(expected);
    const part = entry({ term: "X", heardAs: ["北"] });
    expect(correctTranscript("北京", [part], "zh").changed).toBe(false);
  });

  it("counts no hit where the text already equals the term", () => {
    const e = entry({ term: "NSL", heardAs: ["nsl"] });
    expect(correctTranscript("NSL", [e])).toEqual({ text: "NSL", changed: false, hits: [] });
  });

  it("reports no change plainly", () => {
    expect(correctTranscript("nothing here", [nsl])).toEqual({
      text: "nothing here",
      changed: false,
      hits: [],
    });
  });

  it("skips an entry whose term holds a web address", () => {
    const e = entry({ term: "https://intranet.example/x", heardAs: ["the intranet page"] });
    expect(correctTranscript("open the intranet page", [e]).text).toBe("open the intranet page");
  });
});

describe("sayAsFor", () => {
  it("respells whole terms only", () => {
    expect(sayAsFor("NSL is green", [nsl])).toBe("N S L is green");
    expect(sayAsFor("nsl is green", [nsl])).toBe("N S L is green");
    expect(sayAsFor("NSLX is green", [nsl])).toBe("NSLX is green");
  });

  it("leaves a term without sayAs alone", () => {
    const e = entry({ term: "NSL", heardAs: ["en es el"] });
    expect(sayAsFor("NSL is green", [e])).toBe("NSL is green");
  });
});

describe("VocabularyEntrySchema", () => {
  const ok = {
    id: "1",
    term: "NSL",
    heardAs: ["en es el"],
    addedBy: "settings",
    addedAt: "2026-12-15T00:00:00Z",
  };
  it("accepts a good entry and caps the list size constant", () => {
    expect(VocabularyEntrySchema.safeParse(ok).success).toBe(true);
    expect(MAX_VOCABULARY_ENTRIES).toBe(200);
  });
  it("rejects what the limits forbid", () => {
    const bad = (o: object) => VocabularyEntrySchema.safeParse({ ...ok, ...o }).success;
    expect(bad({ term: "x".repeat(41) })).toBe(false);
    expect(bad({ heardAs: ["a", "b", "c", "d", "e", "f"] })).toBe(false);
    expect(bad({ sayAs: "x".repeat(61) })).toBe(false);
    expect(bad({ term: "a\nb" })).toBe(false);
    expect(bad({ heardAs: ["a\nb"] })).toBe(false);
    expect(bad({ sayAs: "a\nb" })).toBe(false);
    expect(bad({ heardAs: [] })).toBe(false);
    expect(bad({ term: "a\u2028b" })).toBe(false);
    expect(bad({ heardAs: ["a\u2029b"] })).toBe(false);
  });
  it("accepts values exactly at the limits", () => {
    const good = (o: object) => VocabularyEntrySchema.safeParse({ ...ok, ...o }).success;
    expect(good({ term: "x".repeat(40) })).toBe(true);
    expect(good({ heardAs: ["a", "b", "c", "d", "e"] })).toBe(true);
    expect(good({ sayAs: "x".repeat(60) })).toBe(true);
  });
  it("trims surrounding whitespace", () => {
    expect(VocabularyEntrySchema.parse({ ...ok, term: "  NSL  " }).term).toBe("NSL");
  });
});

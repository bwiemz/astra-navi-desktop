import { describe, expect, it } from "vitest";
import { spokenTurn } from "../evals/spokenTurn.ts";
import type { VocabularyEntry } from "../src/core/vocabulary.ts";

const nsl: VocabularyEntry = {
  id: "eval-nsl",
  term: "NSL",
  heardAs: ["en es el"],
  sayAs: "N S L",
  addedBy: "settings",
  addedAt: "2026-12-15T00:00:00.000Z",
};

describe("spokenTurn", () => {
  it("corrects a spoken turn and keeps the raw words", () => {
    expect(spokenTurn("voice:open on en es el", [nsl])).toEqual({
      text: "open on NSL",
      spoken: true,
      heardRaw: "open on en es el",
    });
  });

  it("never corrects a typed turn", () => {
    expect(spokenTurn("open on en es el", [nsl])).toEqual({
      text: "open on en es el",
      spoken: false,
    });
  });

  it("passes a spoken turn through with no vocabulary", () => {
    expect(spokenTurn("voice:hi")).toEqual({ text: "hi", spoken: true });
  });
});

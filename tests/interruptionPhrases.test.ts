import { describe, expect, it } from "vitest";
import {
  herFullName,
  herShortName,
  isNegatedCancelPhrase,
  isSpeechPhrase,
  isWorkPhrase,
  opensWithPhrase,
} from "../src/shared/interruptionPhrases";

describe("interruption phrases", () => {
  it("work phrases match the whole utterance", () => {
    for (const words of [
      "keep working",
      "Keep going.",
      "carry on!",
      "go on",
      "continue",
      "go ahead",
      "please keep working",
      "just keep going",
      "Astra just carry on",
      "please just continue…",
      "keep going thanks",
    ]) {
      expect(isWorkPhrase(words, "Astra"), words).toBe(true);
    }
    for (const words of [
      "Astra, keep working please",
      "carry on, Astra",
      "Astra keep going, thank you",
    ]) {
      expect(isWorkPhrase(words, "Astra"), words).toBe(true);
    }
    for (const words of [
      "keep working, and remember the port is 8080",
      "keep working on the email",
      "carry on with that",
      "yes carry on",
      "finish it",
      "do it",
      "go",
      "",
      "don't keep going",
    ]) {
      expect(isWorkPhrase(words, "Astra"), words).toBe(false);
    }
  });

  it("speech phrases match only stop reading and stop talking", () => {
    for (const words of [
      "stop reading",
      "Stop talking.",
      "Astra, stop reading please",
      "just stop talking",
    ]) {
      expect(isSpeechPhrase(words, "Astra"), words).toBe(true);
    }
    for (const words of [
      "stop",
      "stop reading the file and open it",
      "stop reading and delete it",
      "keep working",
    ]) {
      expect(isSpeechPhrase(words, "Astra"), words).toBe(false);
    }
  });

  it("her name counts only when it is given", () => {
    expect(isWorkPhrase("Astra keep working")).toBe(false);
    expect(isWorkPhrase("Astra keep working", "Astra")).toBe(true);
  });

  it("each leading word counts once", () => {
    expect(isWorkPhrase("please please keep working")).toBe(false);
  });

  it("a two-word name counts whole or by its first word, for both kinds of phrase", () => {
    const work: [string, string][] = [
      ["Kira, keep going", "Kira Moon"],
      ["Kira Moon, keep going", "Kira Moon"],
      ["keep going, Kira", "Kira Moon"],
      ["carry on, Kira Moon", "Kira Moon"],
    ];
    for (const [words, name] of work) {
      expect(isWorkPhrase(words, name), words).toBe(true);
    }
    const speech: [string, string][] = [
      ["Kira, stop talking", "Kira Moon"],
      ["stop talking, Kira Moon", "Kira Moon"],
    ];
    for (const [words, name] of speech) {
      expect(isSpeechPhrase(words, name), words).toBe(true);
    }
    // Her name, whole or not, counts once at each end; another name never does.
    for (const words of [
      "Kira Kira Moon keep going",
      "Kira Moon Kira keep going",
      "Moon, keep going",
    ]) {
      expect(isWorkPhrase(words, "Kira Moon"), words).toBe(false);
    }
  });

  it("the default character's name, as the resolver gives it, counts whole or as Astra", () => {
    const characters: { displayName?: string; untrusted?: boolean }[] = [
      {},
      { displayName: "" },
      { displayName: " Astra Navi " },
      // An untrusted import's name is not hers: she answers to the default.
      { displayName: "Kira Moon", untrusted: true },
    ];
    for (const character of characters) {
      const name = herFullName(character);
      expect(name).toBe("Astra Navi");
      for (const words of ["Astra Navi, keep going", "Astra, keep going", "carry on, Astra Navi"]) {
        expect(isWorkPhrase(words, name), words).toBe(true);
      }
      for (const words of ["Astra Navi, stop reading", "Astra, stop talking"]) {
        expect(isSpeechPhrase(words, name), words).toBe(true);
      }
      expect(isWorkPhrase("Navi, keep going", name)).toBe(false);
      expect(isWorkPhrase("Kira, keep going", name)).toBe(false);
    }
    expect(herFullName({ displayName: " Kira Moon " })).toBe("Kira Moon");
  });

  it("each trailing word counts once for its kind", () => {
    for (const words of [
      "keep going please please",
      "keep going thanks thank you",
      "keep going Astra Astra",
      "keep going Kira Kira Moon",
    ]) {
      expect(isWorkPhrase(words, words.includes("Kira") ? "Kira Moon" : "Astra"), words).toBe(
        false,
      );
    }
    expect(isWorkPhrase("keep going please thanks Astra", "Astra")).toBe(true);
  });

  it("a long hostile input stays fast and is no phrase", () => {
    const hostile = [
      `${"!".repeat(50_000)}x`,
      `${"please ".repeat(20_000)}keep going`,
      `keep going${" please".repeat(20_000)}`,
      `${"Kira ".repeat(20_000)}stop reading`,
      `stop reading${", Kira Moon".repeat(10_000)}`,
      `keep going${" ".repeat(50_000)}…!?${".".repeat(50_000)} x`,
    ];
    const began = performance.now();
    for (const words of hostile) {
      expect(isWorkPhrase(words, "Kira Moon")).toBe(false);
      expect(isSpeechPhrase(words, "Kira Moon")).toBe(false);
    }
    expect(performance.now() - began).toBeLessThan(1_000);
  });

  it("her short name: the default answers to Astra, and an untrusted import's name is not used", () => {
    expect(herShortName({ displayName: "" })).toBe("Astra");
    expect(herShortName({ displayName: "  Astra Navi " })).toBe("Astra");
    expect(herShortName({ displayName: "Kira Moon" })).toBe("Kira Moon");
    expect(herShortName({ displayName: "Kira Moon", untrusted: true })).toBe("Astra");
    expect(herShortName({})).toBe("Astra");
  });

  it("a phrase opens his words only at the front, after her name, please and just, and as whole words", () => {
    for (const words of [
      "Stop talking and keep going",
      "Stop reading, keep working.",
      "stop talking",
      "Stop talking!",
      "Astra, stop talking and keep going",
      "please just stop talking; keep going",
    ]) {
      expect(
        opensWithPhrase(
          words,
          words.toLowerCase().includes("reading") ? "Stop reading" : "stop talking",
          "Astra Navi",
        ),
        words,
      ).toBe(true);
    }
    expect(opensWithPhrase("Kira, stop talking and keep going", "stop talking", "Kira Moon")).toBe(
      true,
    );
    for (const [words, herName] of [
      // A name that is not hers is words, not a command: an untrusted import's resolves to the default.
      ["Kira, stop reading", "Astra Navi"],
      ["can you stop talking about that", "Astra Navi"],
      ["stop talkingheads", "Astra Navi"],
      ["", "Astra Navi"],
    ] as const) {
      expect(
        opensWithPhrase(
          words,
          words.includes("reading") ? "stop reading" : "stop talking",
          herName,
        ),
        words,
      ).toBe(false);
    }
    expect(opensWithPhrase("stop talking", "", "Astra Navi")).toBe(false);
  });

  it("negated-cancel and retracted continuation phrases classify as work resume, never edits", () => {
    const negatedResume = [
      "don't stop everything",
      "Don’t stop everything.",
      "do not stop everything",
      "don't stop",
      "do not stop",
      "don't cancel",
      "don't cancel everything",
      "don't abort",
      "don't abort it",
      "don't stop the calculation",
      "don't stop that",
      "never mind, don't stop",
      "never mind, don't stop everything",
      "wait, don't stop",
      "wait, don't abort",
      "no, don't stop",
      "no, wait, don't stop",
      "Astra, don't stop everything",
      "don't stop everything, keep going",
      "don't stop and keep working",
      "don't cancel, just carry on",
      "please don't stop everything, thanks",
    ];
    for (const words of negatedResume) {
      expect(isNegatedCancelPhrase(words, "Astra Navi"), words).toBe(true);
      expect(isWorkPhrase(words, "Astra Navi"), words).toBe(true);
    }

    for (const words of ["never mind, keep going", "wait, carry on", "no, keep going"]) {
      expect(isWorkPhrase(words, "Astra Navi"), words).toBe(true);
      expect(isNegatedCancelPhrase(words, "Astra Navi"), words).toBe(false);
    }

    const mustNotResume = [
      "actually make it 50 times 17",
      "change that to port 8081",
      "stop and calculate 5 plus 5",
      "don't stop everything, make it 50 times 17",
      "don't stop everything, just quiet down",
      "don't stop everything, just be quiet",
      "don't stop everything, just stop talking",
      "don't stop talking",
      "don't stop the server",
      "don't cancel the meeting",
      "don't keep going",
      "don't stop if it fails",
      "never mind",
      "wait",
      "no",
      "stop",
      "stop everything",
      "wait wait don't stop",
    ];
    for (const words of mustNotResume) {
      expect(isWorkPhrase(words, "Astra Navi"), `isWorkPhrase: ${words}`).toBe(false);
      expect(isNegatedCancelPhrase(words, "Astra Navi"), `isNegatedCancelPhrase: ${words}`).toBe(
        false,
      );
    }
  });
});

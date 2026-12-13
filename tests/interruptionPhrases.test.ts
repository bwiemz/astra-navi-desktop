import { describe, expect, it } from "vitest";
import { isSpeechPhrase, isWorkPhrase } from "../src/shared/interruptionPhrases";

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
});

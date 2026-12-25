import { describe, expect, it } from "vitest";
import { beginningOf, SpeechPace } from "../src/core/voice/speechCuts.ts";

const begin = (text: string, insidePhrase = true): string | null => {
  const cut = beginningOf(text, insidePhrase);
  return cut === -1 ? null : text.slice(0, cut).trim();
};

describe("where the beginning of a sentence is cut off", () => {
  it.each([
    ["Okay, I will do that for you.", "Okay,"],
    ["You have three things today, the dentist at nine.", "You have three things today,"],
    ["He said “Go.” Then he left the room.", "He said “Go.”"],
    ["今天天气很好，我们去公园吧", "今天天气很好，"],
    // No pause soon enough: a blank, once there is enough to begin with.
    ["Your reminder to call the dentist is set for nine.", "Your reminder to call the"],
    ["Yes, I can do that for you as soon as I am back.", "Yes, I can do that for you"],
    // Never inside a number or behind an abbreviation, but before them.
    ["It is 1,000 metres to the summit.", "It is"],
    ["Mr. and Mrs. Lee are here.", "Mr. and"],
    ["Is Dr. Lee in the house?", "Is Dr."],
    ["It is at 9:30 today.", null],
    ["Version 2.5 is out.", null],
    ["It is in notes.md and the plan is there.", "It is in notes.md and the"],
    ["All done.", null],
    ["Of course!”", null],
    ["Ok, yes.", null],
  ])("%s", (text, expected) => {
    expect(begin(text)).toBe(expected);
  });

  it("is a pause only, once there is enough to hear", () => {
    expect(begin("Your reminder to call the dentist is set for nine.", false)).toBeNull();
    expect(begin("It is 1,000 metres to the summit.", false)).toBeNull();
    expect(begin("the dentist at nine, lunch with Sam at noon.", false)).toBe(
      "the dentist at nine,",
    );
  });
});

describe("how long a voice takes", () => {
  it("is unknown until it has made something, and then goes with the last ones", () => {
    const pace = new SpeechPace();
    expect(pace.expect("anything")).toBe(Number.POSITIVE_INFINITY);
    pace.note("a".repeat(30), 500);
    expect(pace.expect("a".repeat(30))).toBeCloseTo(650);
    expect(pace.expect("a".repeat(80))).toBeCloseTo(1_300);
    for (let i = 0; i < 20; i += 1) pace.note("a".repeat(30), 50);
    expect(pace.expect("a".repeat(30))).toBeCloseTo(65, 0);
  });
});

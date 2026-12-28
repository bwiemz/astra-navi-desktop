import { describe, expect, it } from "vitest";
import { LANGUAGES } from "../src/core/languages.ts";
import { PROVENANCE_CLASSES } from "../src/core/memory.ts";
import {
  addressTermsFor,
  askedToRemember,
  carriesFiles,
  classifyNoteProvenance,
  contentWords,
  HER_NAMES,
  katakanaToRomaji,
  OWNER_MESSAGES_KEPT,
  ownerReferencesOldNoteCrossScript,
  PASTE_CHARS,
  pointsAtScreen,
  provenanceMark,
  RELATED_SHARE,
  sharedWordShare,
} from "../src/core/memoryProvenance.ts";
import { formatAttachedPrompt } from "../src/shared/dropPrompt.ts";

type Expected = "owner_direct" | "agent_inferred";
type Replacing = { text: string; told: boolean };
type Row = [
  noteText: string,
  ownerMessages: string[],
  replacing: Replacing | undefined,
  addressTerms: string[] | undefined,
  expected: Expected,
];

const OD = "owner_direct" as const;
const AI = "agent_inferred" as const;
const WORK_FACT = "I work at Hexa Labs as a tools programmer";
const WORK_NOTE = "Captain works at Hexa Labs as a tools programmer";
const OLD_MIA = { text: "Captain's sister is named Mia", told: true };
const FILLERS = [
  "good morning",
  "what time is it",
  "play some music",
  "thanks a lot",
  "open the browser",
  "turn the volume down",
];
const PASTE = `remember this address: Captain's delivery address is 14 Elm Street Unit 9 Springfield. ${"lorem ipsum dolor sit amet ".repeat(24)}`;
const PASTE_NO_ASK = PASTE.replace("remember this address: ", "");
const PASTE_NOTE = "Captain's delivery address is 14 Elm Street Unit 9 Springfield";
/** The address terms production passes for the default address (I5). */
const PROD = addressTermsFor("Captain");
/** A paste with "note that" in its middle and no ask at its head: web text, not his request. */
const PASTE_ASK_INSIDE = `${"lorem ipsum dolor sit amet ".repeat(12)}note that ${PASTE_NOTE}. ${"lorem ipsum dolor sit amet ".repeat(12)}`;
/** A paste that ends with his ask: only the head is read, so it files "I gathered". */
const PASTE_ASK_AT_END = `${PASTE_NO_ASK.trimEnd()}. Please remember this.`;

const rows: Row[] = [
  // Dictated and "keep in mind".
  [
    "Captain's sister is named Mira",
    ["Remember that my sister's name is Mira."],
    undefined,
    undefined,
    OD,
  ],
  [
    "Captain is allergic to peanuts",
    ["keep in mind I'm allergic to peanuts"],
    undefined,
    undefined,
    OD,
  ],
  [
    "Captain's dog is called Biscuit",
    ["don't forget my dog is called Biscuit"],
    undefined,
    undefined,
    OD,
  ],
  [
    "Captain's cat is called Miso",
    ["make a note: my cat is called Miso"],
    undefined,
    undefined,
    OD,
  ],
  [
    "Captain's curly quote name is Mira",
    ["note that my curly quote name’s Mira"],
    undefined,
    undefined,
    OD,
  ],
  // Unasked but his own words.
  [WORK_NOTE, [WORK_FACT], undefined, undefined, OD],
  [WORK_NOTE, ["I work at Hexa Labs", "as a tools programmer"], undefined, undefined, OD],
  ["captain WORKS at hexa labs as a TOOLS programmer", [WORK_FACT], undefined, undefined, OD],
  // Inferred from a mood or an unrelated remark.
  ["Captain prefers dark mode", ["ugh this screen is too bright"], undefined, undefined, AI],
  ["Captain asked about weather", ["what's the weather like"], undefined, undefined, AI],
  ["Captain lives in Boston", ["good morning"], undefined, undefined, AI],
  ["Captain prefers dark mode", [], undefined, undefined, AI],
  ["Captain", ["Captain Captain"], undefined, undefined, AI],
  // Negated asks are not the asked bar.
  [
    "Captain garage code opens shed 4417",
    ["don't remember that, my garage code is 4417, it's nothing"],
    undefined,
    undefined,
    AI,
  ],
  [
    "Captain garage code opens shed 4417",
    ["remember that, my garage code is 4417, it's nothing"],
    undefined,
    undefined,
    OD,
  ],
  [
    "Captain garage code opens shed 4417",
    ["forget it, my garage code is 4417, it's nothing"],
    undefined,
    undefined,
    AI,
  ],
  [
    "Captain's sister is named Mira",
    ["no need to remember, my sister's name is Mira"],
    undefined,
    undefined,
    OD,
  ],
  // The thresholds: 0.8 unasked, 0.5 asked.
  [
    "Captain likes strong green tea with honey",
    ["I like strong green tea"],
    undefined,
    undefined,
    OD,
  ],
  ["Captain likes green tea with honey", ["I like green tea"], undefined, undefined, AI],
  [
    "Captain owns blue road bicycle",
    ["remember that I own a red bicycle"],
    undefined,
    undefined,
    OD,
  ],
  ["Captain owns blue road bicycle", ["remember that I like bicycle"], undefined, undefined, AI],
  ["Captain owns blue road bicycle", ["I own a red bicycle"], undefined, undefined, AI],
  // Every key detail must be his, under either bar (R23): names, numbers, katakana.
  [
    "Captain's sister is named Mia",
    ["Remember that my sister's name is Mira."],
    undefined,
    undefined,
    AI,
  ],
  [
    "Captain's garage code is 4471",
    ["remember that my garage code is 4417"],
    undefined,
    undefined,
    AI,
  ],
  ["Captain's sister is Mira", ["remember my sister is mira"], undefined, undefined, OD],
  ["艦長の妹の名前はミア", ["妹の名前はミラだよ。覚えておいて。"], undefined, PROD, AI],
  ["艦長の妹の名前はミラ", ["妹の名前はミラだよ。覚えておいて。"], undefined, PROD, OD],
  // Her own name in her note stands for "you" in his words: it is not a detail (R25).
  [
    "Captain wants Astra to speak Japanese",
    ["remember I want you to speak Japanese"],
    undefined,
    PROD,
    OD,
  ],
  [
    "Captain wants Ai-Chan to speak Japanese",
    ["remember I want you to speak Japanese"],
    undefined,
    PROD,
    OD,
  ],
  [
    "艦長はアストラに日本語で話してほしい",
    ["日本語で話してほしい、覚えておいて"],
    undefined,
    PROD,
    OD,
  ],
  [
    "Captain wants Astra to call his sister Mia",
    ["remember I want you to call my sister Mira"],
    undefined,
    PROD,
    AI,
  ],
  // Unasked: 4 of 5 words are his (0.8), but the company is not.
  [WORK_NOTE, ["I work at Hexa Corp as a tools programmer"], undefined, undefined, AI],
  ["Captain works at IBM", ["remember I work at Google"], undefined, undefined, AI],
  ["Captain works at IBM", ["remember I work at ibm"], undefined, undefined, OD],
  // Separators inside a number do not matter; a different number does.
  [
    "Captain's garage code is 4,417",
    ["remember that my garage code is 4417"],
    undefined,
    undefined,
    OD,
  ],
  ["Captain's phone is 555-1234", ["remember my phone is 555 1234"], undefined, undefined, OD],
  ["Captain's phone is 555-1234", ["remember my phone is 555 1243"], undefined, undefined, AI],
  // A capital that starts a sentence names nothing; one after "Dr." does.
  [
    "Captain's sister is Mira. Lovely name",
    ["remember that my sister is Mira"],
    undefined,
    undefined,
    OD,
  ],
  [
    "Captain's sister is Mira, a Lovely name",
    ["remember that my sister is Mira"],
    undefined,
    undefined,
    AI,
  ],
  ["Captain's doctor is Dr. Okafor", ["remember my doctor is Dr. Smith"], undefined, undefined, AI],
  ["Captain's doctor is Dr. Okafor", ["remember my doctor is dr okafor"], undefined, undefined, OD],
  // The ask must be in one of the last two counted messages.
  [
    "Captain garage code opens shed 4417",
    ["remember that my garage code is 4417", ...FILLERS.slice(0, 2)],
    undefined,
    undefined,
    AI,
  ],
  [
    "Captain garage code opens shed 4417",
    ["remember that my garage code is 4417", ...FILLERS.slice(0, 1)],
    undefined,
    undefined,
    OD,
  ],
  [
    "Captain garage code opens shed 4417",
    ["remember that my garage code is 4417"],
    undefined,
    undefined,
    OD,
  ],
  // Pastes.
  [PASTE_NOTE, [PASTE_NO_ASK], undefined, undefined, AI],
  [PASTE_NOTE, [PASTE], undefined, undefined, OD],
  // An ask counts in a long message only at its head (R20).
  [PASTE_NOTE, [PASTE_ASK_INSIDE], undefined, undefined, AI],
  [PASTE_NOTE, [PASTE_ASK_AT_END], undefined, undefined, AI],
  // Custom address terms.
  ["Boss's sister is Mira", ["my sister is Mira"], undefined, ["Boss"], OD],
  ["Boss's sister is Mira", ["my sister is Mira"], undefined, undefined, AI],
  ["キャプテンの妹はミラ", ["妹はミラ"], undefined, ["キャプテン"], OD],
  // Japanese and Chinese.
  [
    "キャプテンの妹の名前はミラ",
    ["妹の名前はミラだよ。覚えておいて。"],
    undefined,
    ["キャプテン"],
    OD,
  ],
  ["キャプテンの妹の名前はミラ", ["今日はいい天気ですね"], undefined, ["キャプテン"], AI],
  ["キャプテンは暗い画面が好き", ["画面がまぶしい"], undefined, ["キャプテン"], AI],
  ["キャプテンの猫はミソ", ["猫はミソ、メモして"], undefined, ["キャプテン"], OD],
  ["队长的妹妹叫米拉", ["记住，我妹妹叫米拉。"], undefined, ["队长"], OD],
  ["队长的妹妹叫米拉", ["我妹妹叫米拉"], undefined, ["队长"], OD],
  ["队长喜欢深色模式", ["屏幕太亮了"], undefined, ["队长"], AI],
  // The default Japanese and Chinese address, with the list production passes (I5).
  ["艦長の妹の名前はミラ", ["妹の名前はミラ"], undefined, PROD, OD],
  ["艦長の妹の名前はミラ", ["今日はいい天気ですね"], undefined, PROD, AI],
  ["艦長の猫はミソ", ["猫はミソ、覚えておいて"], undefined, PROD, OD],
  ["舰长的妹妹叫米拉", ["我妹妹叫米拉"], undefined, PROD, OD],
  ["舰长喜欢深色模式", ["屏幕太亮了"], undefined, PROD, AI],
  ["Captain's sister is named Mira", ["my sister's name is Mira"], undefined, PROD, OD],
  // Corrections of a note he told her.
  ["Captain's sister is named Mira", ["no, her name is Mira"], OLD_MIA, undefined, OD],
  ["Captain's sister is named Mira", ["hmm, not sure about that"], OLD_MIA, undefined, AI],
  ["Captain's sister is named Mia", ["yes that's right"], OLD_MIA, undefined, AI],
  [
    "Captain's sister is named Mira and lives in Boston",
    ["her name is Mira"],
    OLD_MIA,
    undefined,
    AI,
  ],
  [
    "Captain lives in Denver",
    ["I moved to Denver"],
    { text: "Captain lives in Boston", told: true },
    undefined,
    OD,
  ],
  ["Captain's sister", ["her name is Mira"], OLD_MIA, undefined, AI],
  ["Captain's sister is named Mira", [PASTE_NO_ASK + " her name is Mira"], OLD_MIA, undefined, AI],
  // Correction of a note she only gathered: the plain rule applies.
  [
    "Captain's sister is named Mira",
    ["my sister's name is Mira"],
    { ...OLD_MIA, told: false },
    undefined,
    OD,
  ],
  [
    "Captain's sister is named Mira",
    ["hmm, not sure about that"],
    { ...OLD_MIA, told: false },
    undefined,
    AI,
  ],
  // From one to another, in other words than his.
  [
    "Captain switched his bank from Sparkasse to N26",
    ["changed my bank from sparkasse to n26"],
    { text: "Captain's bank is Sparkasse", told: true },
    undefined,
    OD,
  ],
  [
    "Captain switched his bank from Sparkasse to DKB",
    ["changed my bank from sparkasse to n26"],
    { text: "Captain's bank is Sparkasse", told: true },
    undefined,
    AI,
  ],
  [
    "Captain switched his bank from Sparkasse to N26",
    ["is n26 any good? im still with sparkasse"],
    { text: "Captain's bank is Sparkasse", told: true },
    undefined,
    AI,
  ],
  [
    "Captain switched from Windows to Linux",
    ["the bus goes from windows street to linux avenue"],
    { text: "Captain uses Windows", told: true },
    undefined,
    AI,
  ],
  // Only the last six messages count.
  [WORK_NOTE, [WORK_FACT, ...FILLERS], undefined, undefined, AI],
  [WORK_NOTE, [...FILLERS.slice(0, 1), WORK_FACT, ...FILLERS.slice(1)], undefined, undefined, OD],
  // Cross-script Japanese correction of an English owner-direct note (katakana Hepburn romaji).
  [
    "Captain's sister is named Mira",
    ["違うよ、妹の名前はミアじゃなくてミラ。直しておいて。"],
    OLD_MIA,
    PROD,
    OD,
  ],
  [
    "艦長の妹の名前はミラ",
    ["違うよ、妹の名前はミアじゃなくてミラ。直しておいて。"],
    OLD_MIA,
    PROD,
    OD,
  ],
  [
    "Captain's sister is named Mira and lives in Boston",
    ["違うよ、妹の名前はミアじゃなくてミラ。直しておいて。"],
    OLD_MIA,
    PROD,
    AI,
  ],
  // Cross-script Japanese dictation saved in English keeps owner_direct when explicitly asked and every naming detail matches owner katakana.
  [
    "Captain's sister is named Mira",
    ["妹の名前はミラだよ。覚えておいて。"],
    undefined,
    PROD,
    OD,
  ],
  [
    "Captain's sister is named Mira and lives in Boston",
    ["妹の名前はミラだよ。覚えておいて。"],
    undefined,
    PROD,
    AI,
  ],
  [
    "Captain's sister is named Mira",
    ["妹の名前はミラだよ。"],
    undefined,
    PROD,
    AI,
  ],
];

describe("classifyNoteProvenance table", () => {
  it("has at least 40 rows", () => {
    expect(rows.length).toBeGreaterThanOrEqual(40);
  });

  it("builds a paste longer than the paste limit", () => {
    expect(PASTE_NO_ASK.length).toBeGreaterThan(PASTE_CHARS);
    expect(PASTE_ASK_INSIDE.length).toBeGreaterThan(600);
    expect(PASTE_ASK_INSIDE.indexOf("note that")).toBeGreaterThan(120);
    // The ask at its end is a real one: alone, it would count.
    expect(askedToRemember(PASTE_ASK_AT_END)).toBe(true);
    expect(askedToRemember(PASTE_ASK_INSIDE)).toBe(true);
  });

  it("keeps six messages", () => {
    expect(OWNER_MESSAGES_KEPT).toBe(6);
    expect(FILLERS).toHaveLength(OWNER_MESSAGES_KEPT);
  });

  it.each(rows)(
    "%s | %j | %j | %j -> %s",
    (noteText, ownerMessages, replacing, addressTerms, expected) => {
      const input = {
        noteText,
        ownerMessages,
        addressTerms: addressTerms ?? ["Captain"],
        ...(replacing ? { replacing } : {}),
      };
      expect(classifyNoteProvenance(input)).toBe(expected);
    },
  );
});

describe("askedToRemember", () => {
  it.each([
    "remember that",
    "Please remember that my sister is Mira",
    "note that I am vegan",
    "Can you remember that my sister is Mira?",
    "could you remember this address: 14 Elm Street",
    "would you remember that I am vegan",
    "will you remember my cat is Miso",
    "keep in mind I'm allergic",
    "don't forget my dog is Biscuit",
    "make a note: call Sam",
    "覚えて",
    "覚えておいて",
    "覚えててね",
    "忘れないで",
    "メモして",
    "记住",
    "别忘了",
    "记一下",
  ])("is true for %s", (message) => {
    expect(askedToRemember(message)).toBe(true);
  });

  it.each([
    "don't remember that",
    "forget it",
    "no need to remember",
    "do you remember?",
    "I remember when it rained",
    "I remember that restaurant",
    "I remember that she said Mia",
    "did you remember that?",
    "",
    // Japanese: "I don't remember", "no need to remember", "do you remember?".
    "覚えてない",
    "妹の名前、覚えてないの",
    "覚えなくていいよ",
    "覚えてる？",
    "覚えてる?",
    "妹の名前覚えてる？",
    // Chinese: "don't remember", "don't note it".
    "不要记住",
    "不要记住这个",
    "别记了",
  ])("is false for %j", (message) => {
    expect(askedToRemember(message)).toBe(false);
  });
});

describe("provenanceMark", () => {
  it.each(PROVENANCE_CLASSES)("marks %s", (cls) => {
    expect(provenanceMark(cls)).toBe(cls === "owner_direct" ? "you told me" : "I gathered");
  });
});

describe("contentWords", () => {
  it("drops address terms, stop words and the word user, and stems", () => {
    expect(contentWords("The user's Captain works at Hexa Labs", ["Captain"])).toEqual(
      new Set(["work", "hexa", "lab"]),
    );
  });

  it("folds pronoun pairs together", () => {
    expect(contentWords("my dog")).toEqual(contentWords("your dog"));
    expect(contentWords("I like tea")).toEqual(contentWords("you like tea"));
  });
});

describe("sharedWordShare", () => {
  it("finds a related note", () => {
    expect(
      sharedWordShare("my sister's name is Mia", "Captain's sister is named Mira", ["Captain"]),
    ).toBeGreaterThanOrEqual(RELATED_SHARE);
  });

  it("does not relate unrelated notes", () => {
    expect(
      sharedWordShare("Captain lives in Boston", "Captain prefers dark mode", ["Captain"]),
    ).toBeLessThan(RELATED_SHARE);
  });

  it("is zero when either side has no content words", () => {
    expect(sharedWordShare("the", "Captain prefers dark mode", ["Captain"])).toBe(0);
  });

  it("does not let the default Japanese or Chinese address alone relate two notes (I5)", () => {
    // With the address left in, each pair shares half its words: "related".
    expect(sharedWordShare("艦長は寿司", "艦長は東京", ["Captain"])).toBe(RELATED_SHARE);
    expect(sharedWordShare("舰长的猫", "舰长的车", ["Captain"])).toBe(RELATED_SHARE);
    expect(sharedWordShare("艦長は寿司", "艦長は東京", PROD)).toBeLessThan(RELATED_SHARE);
    expect(sharedWordShare("舰长的猫", "舰长的车", PROD)).toBeLessThan(RELATED_SHARE);
  });
});

describe("addressTermsFor (I5)", () => {
  it("always holds Captain and the default Japanese and Chinese address, once each", () => {
    expect(addressTermsFor("Captain")).toEqual(["Captain", "艦長", "舰长"]);
    expect(addressTermsFor("Boss")).toEqual(["Boss", "Captain", "艦長", "舰长"]);
    expect(addressTermsFor(" 艦長 ")).toEqual(["艦長", "Captain", "舰长"]);
    expect(addressTermsFor("")).toEqual(["Captain", "艦長", "舰长"]);
  });

  it("takes the Japanese and Chinese forms her instructions use", () => {
    expect(LANGUAGES.ja.instruction).toContain("「艦長」");
    expect(LANGUAGES.zh.instruction).toContain("“舰长”");
  });
});

describe("HER_NAMES (R25)", () => {
  it("holds her English, Japanese and Chinese names and AI-chan", () => {
    expect(HER_NAMES).toEqual(["Astra", "アストラ", "阿斯特拉", "AI-chan"]);
  });

  it("takes the names her instructions give her", () => {
    expect(LANGUAGES.en.instruction).toContain('yourself "Astra"');
    expect(LANGUAGES.ja.instruction).toContain("「アストラ」");
    expect(LANGUAGES.zh.instruction).toContain("“阿斯特拉”");
  });
});

describe("carriesFiles", () => {
  const CUT_IN = '[Interrupted mid-sentence at word 4; user heard: "Say carry on if"]';
  const POINTED =
    '<pointed_element untrusted="true" x="1" y="2">[Dropped document "x"]</pointed_element>';

  it("is true for a message with dropped or attached files, typed words or none", () => {
    const read = { kind: "document" as const, path: "/h/a.txt", name: "a.txt", inspectedText: "A" };
    const pathOnly = { kind: "image" as const, path: "/h/b.png", name: "b.png" };
    const failed = { ...pathOnly, name: "c.png", inspectionError: "too large" };
    for (const file of [read, pathOnly, failed]) {
      expect(carriesFiles(formatAttachedPrompt("carry on", [file])), file.name).toBe(true);
      expect(carriesFiles(formatAttachedPrompt("", [file])), file.name).toBe(true);
    }
  });

  it("is false for plain text, a pointed element alone and the barge-in line alone", () => {
    expect(carriesFiles("carry on")).toBe(false);
    expect(carriesFiles(formatAttachedPrompt("carry on", []))).toBe(false);
    // What the pointer was on is screen text, even when it reads like a file's head.
    expect(carriesFiles(POINTED)).toBe(false);
    expect(carriesFiles(`do it\n${POINTED}`)).toBe(false);
    expect(carriesFiles(CUT_IN)).toBe(false);
    expect(carriesFiles(`${CUT_IN}\ncarry on`)).toBe(false);
  });
});

describe("pointsAtScreen", () => {
  it("is true when an element he pointed at rides along", () => {
    const full =
      '<pointed_element untrusted="true" x="1" y="2" app="Firefox">Pay</pointed_element>';
    for (const text of [
      `do it\n${full}`,
      `[Interrupted mid-sentence at word 2; user heard: "x"]\nwhat is this?\n${full}`,
      '<pointed_element untrusted="true">a</pointed_element>',
    ]) {
      // Asked twice: the answer does not hang on the one before.
      expect(pointsAtScreen(text), text).toBe(true);
      expect(pointsAtScreen(text), text).toBe(true);
    }
  });

  it("is false for plain text, the barge-in line and a file message", () => {
    expect(pointsAtScreen("Add up the invoices on that page.")).toBe(false);
    expect(pointsAtScreen('[Interrupted mid-sentence at word 4; user heard: "x"]\ncarry on')).toBe(
      false,
    );
    const file = { kind: "document" as const, path: "/h/a.txt", name: "a.txt", inspectedText: "A" };
    expect(pointsAtScreen(formatAttachedPrompt("carry on", [file]))).toBe(false);
  });
});

describe("katakanaToRomaji and ownerReferencesOldNoteCrossScript", () => {
  it("transliterates katakana runs to Hepburn romaji deterministically", () => {
    expect(katakanaToRomaji("ミラ")).toBe("mira");
    expect(katakanaToRomaji("ミア")).toBe("mia");
    expect(katakanaToRomaji("コーヒー")).toBe("kohi");
  });

  it("matches Japanese katakana owner references against English old notes", () => {
    expect(
      ownerReferencesOldNoteCrossScript(
        "Captain's sister is named Mia",
        "艦長の妹の名前はミラ",
        ["違うよ、妹の名前はミアじゃなくてミラ。直しておいて。"],
        PROD,
      ),
    ).toBe(true);
    expect(
      ownerReferencesOldNoteCrossScript(
        "Captain's sister is named Mia",
        "艦長の妹の名前はミラ",
        ["今日はいい天気ですね。"],
        PROD,
      ),
    ).toBe(false);
  });

  it("classifies bilingual cross-script dictated notes as owner_direct while rejecting unstated names", () => {
    expect(
      classifyNoteProvenance({
        noteText: "Captain's younger sister is named Mira (ミラ).",
        ownerMessages: ["妹の名前はミラだよ。覚えておいて。"],
        addressTerms: PROD,
      }),
    ).toBe("owner_direct");
    expect(
      classifyNoteProvenance({
        noteText: "Captain's younger sister is named Sarah (ミラ).",
        ownerMessages: ["妹の名前はミラだよ。覚えておいて。"],
        addressTerms: PROD,
      }),
    ).toBe("agent_inferred");
  });
});

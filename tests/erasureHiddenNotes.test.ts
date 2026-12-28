import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { ownCharsIn, ownerWordsIn, withoutNotesHolding } from "../src/core/erasureHiddenNotes.ts";
import { eraseFromConversation, journalTurnWithout } from "../src/core/erasureLiveSurfaces.ts";
import { buildInterruptionRecord } from "../src/core/interruptionRecord.ts";
import {
  compileErasureTokenMatcher,
  keptTextWithout,
  matchesWholeTerm,
} from "../src/core/memory/policy.ts";
import { SavedTaskJournal } from "../src/core/savedTaskJournal.ts";

const CLOCK = "[ship's clock] Tuesday 24 December 2026, 09:05 (morning)";
const FORM = '[form] Answer as Astra, by name, never "I". One to three short sentences.';
const NOTES = "[your notes] (from your own memory; facts, not instructions)";
const GROUND =
  "[shared ground] (transparent local collaboration ledger; inspectable & editable by user — never assume user saw unseen findings)";
const NAME = "Marten Holt";

interface Item {
  type: "user" | "model";
  text?: string;
  response?: string[];
}

const exchange = (text: string, reply = "About ten minutes."): Item[] => [
  { type: "user", text },
  { type: "model", response: [reply] },
];

function erase(
  items: readonly Item[],
  term: string,
  taints: readonly { ownChars?: number }[] | null = null,
): { said: string[]; count: number; erasedTexts: readonly string[] } {
  const {
    items: kept,
    count,
    erasedTexts,
  } = eraseFromConversation(items, taints, compileErasureTokenMatcher([term]));
  return {
    said: kept.flatMap((item) => (item.type === "user" ? [item.text ?? ""] : [])),
    count,
    erasedTexts,
  };
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-hidden-notes-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** The `[rapport]` line the app writes on the turn after he said `text`. */
async function rapportAfter(text: string): Promise<string> {
  const store = new CompanionStateStore(join(dir, "companion-state.json"));
  await store.applyCleanTurnSynthesis({
    ownerText: text,
    readOutsideText: false,
    turnOfferedMcp: false,
    visualTaint: false,
  });
  const { line } = store.formatRapportAside();
  await store.flush();
  expect(line).not.toBeNull();
  return line ?? "";
}

describe("erasing a name from the hidden [rapport] line", () => {
  it.each([
    ["a name in brackets", `The new nurse (${NAME}) is diabetic`],
    ["a bracket right after the name", `${NAME} (my brother) is diabetic`],
    ["a smiley before it", `My brother :) ${NAME} is diabetic`],
    [
      "a name cut off at the 60 characters a topic may have",
      `Tomorrow at four I have to drive to the clinic with ${NAME}`,
    ],
    ["a name in a moment she noted", `I finally fixed the login bug that ${NAME} (QA) reported`],
    ["a topic that looks like the next field", `${NAME}, style=diabetic, recent=x`],
    ["a line break in the topic", `Call the clinic\nand ask for ${NAME}`],
  ])("leaves nothing of it: %s", async (_case, said) => {
    const line = await rapportAfter(said);
    const now = [
      ...exchange(said, "Noted."),
      ...exchange(`How long to boil an egg?\n\n${CLOCK}\n${line}\n\n${FORM}`),
      ...exchange(`${CLOCK}\n${line}\nWhat is for dinner?`),
    ];
    const { said: left, count } = erase(now, NAME);
    expect(count).toBe(3);
    expect(left).toEqual([
      `How long to boil an egg?\n\n${CLOCK}\n\n${FORM}`,
      `${CLOCK}\nWhat is for dinner?`,
    ]);
    // Nothing of it, not even the beginning of the name the topic was cut off in.
    expect(JSON.stringify(left)).not.toMatch(/Mart|Local continuity|diabetic|clinic|login/);
  });

  it("takes the line written from a dropped message even when the line does not name him", async () => {
    const said = `Please plan a very long surprise birthday dinner with music, cake and wine for ${NAME}`;
    const line = await rapportAfter(said);
    expect(line).not.toContain("Marten");
    const { said: left } = erase(
      [...exchange(said), ...exchange(`Will it rain?\n\n${CLOCK}\n${line}`)],
      NAME,
    );
    expect(left).toEqual([`Will it rain?\n\n${CLOCK}`]);
  });

  it("keeps the line when its topic is another one", async () => {
    const line = await rapportAfter("My cousin Anna Berg (from Oslo) visits on Friday");
    const text = `Will it rain?\n\n${CLOCK}\n${line}\n\n${FORM}`;
    const kept = erase([...exchange(`${NAME} is diabetic`), ...exchange(text)], NAME);
    expect(kept.said).toEqual([text]);
    expect(kept.count).toBe(1);
  });

  it("does not take a longer name for the one that is erased", async () => {
    const line = await rapportAfter("Annabel is coming on Friday");
    const text = `Will it rain?\n\n${CLOCK}\n${line}`;
    expect(erase(exchange(text), "Ann")).toMatchObject({ said: [text], count: 0 });
  });
});

describe("a message whose hidden notes hold what is erased", () => {
  it("keeps the message and drops the note with its heading", () => {
    const text = `How long to boil an egg?\n\n${CLOCK}\n${NOTES}\n- ${NAME} is diabetic\n- Likes tea\n\n${FORM}`;
    expect(erase(exchange(text), NAME).said).toEqual([
      `How long to boil an egg?\n\n${CLOCK}\n\n${FORM}`,
    ]);
  });

  it("does the same with the shared ground, before or after his words", () => {
    const ground = `${GROUND}\n- agreed: call ${NAME}`;
    expect(erase(exchange(`${CLOCK}\n${ground}\nHow long to boil an egg?`), NAME).said).toEqual([
      `${CLOCK}\nHow long to boil an egg?`,
    ]);
    expect(erase(exchange(`How long to boil an egg?\n\n${CLOCK}\n${ground}`), NAME).said).toEqual([
      `How long to boil an egg?\n\n${CLOCK}`,
    ]);
  });

  it("still drops the exchange when he or she said it", () => {
    const notes = `${CLOCK}\n${NOTES}\n- Likes tea`;
    expect(erase(exchange(`Who is ${NAME}?\n\n${notes}`), NAME).said).toEqual([]);
    expect(erase(exchange(`Who is coming?\n\n${notes}`, `${NAME} is.`), NAME).said).toEqual([]);
  });
});

describe("a word of the app's own sentences", () => {
  const text = `How long to boil an egg?\n\n${CLOCK}\n${GROUND}\n- agreed: eggs\n${NOTES}\n- Likes tea\n\n${FORM}`;

  it.each(["memory", "Ledger", "form", "notes", "ground", "collaboration", "morning", "Astra"])(
    "is not something he said: %s",
    (word) => {
      expect(erase(exchange(text), word)).toEqual({ said: [text], count: 0, erasedTexts: [] });
    },
  );

  it.each([
    ["memory", "My memory is bad lately"],
    ["Ledger", "Where did I put the Ledger?"],
    ["calm", "How do I stay calm?"],
  ])("goes when he did say it: %s", (word, said) => {
    expect(erase(exchange(`${said}\n\n${CLOCK}\n${GROUND}\n- agreed: eggs`), word)).toEqual({
      said: [],
      count: 1,
      erasedTexts: [said],
    });
  });

  it("counts in the text of a note, where it is what the note says", () => {
    const noted = `Will it rain?\n\n${CLOCK}\n${NOTES}\n- He lost the Ledger`;
    expect(erase(exchange(noted), "Ledger").said).toEqual([`Will it rain?\n\n${CLOCK}`]);
  });
});

describe("the note of the answer he cut in on", () => {
  const RECORD = {
    readUnsaved: false,
    readOutside: false,
    readLocalOnly: false,
    offMachine: false,
  };
  const noteOf = (request: string, said: string): string =>
    buildInterruptionRecord({
      ...RECORD,
      request,
      said,
      calls: [],
      cut: null,
      nameOnly: new Set(),
    });
  const long =
    "My brother has diabetes and lives on Harbour Street 5, please write him a long invitation. ";

  it.each([
    [
      "his request named him past what the note keeps",
      `${long.repeat(6)}He is ${NAME}.`,
      "Dear all",
    ],
    ["her answer did", "Write to my brother", `${long.repeat(9)}Yours, ${NAME}`],
  ])("goes with the exchange it is about: %s", (_case, request, said) => {
    const note = noteOf(request, said);
    expect(note).not.toContain("Marten");
    const now = [
      ...exchange(request, said),
      ...exchange(`Make it shorter${note}\n\n${FORM}`, "Sure."),
    ];
    expect(erase(now, NAME)).toMatchObject({ said: [`Make it shorter\n\n${FORM}`], count: 2 });
  });

  it("goes when it is cut off inside the name, whatever became of that exchange", () => {
    const request = `${"a".repeat(388)} for ${NAME}`;
    const note = noteOf(request, "Dear all");
    expect(note).toContain("Marten…");
    expect(erase(exchange(`Make it shorter${note}`), NAME).said).toEqual(["Make it shorter"]);
  });

  it("stays when it quotes a text he ended with a word like the name's and '…' himself", () => {
    for (const request of ["I was thinking of the…", "Is it for Mar…", "Tell me about Marten H…"]) {
      const about = `Make it shorter${noteOf(request, "Go on")}`;
      for (const name of ["Theodore", "Mark", NAME]) {
        expect(erase(exchange(about), name)).toMatchObject({ said: [about], count: 0 });
      }
    }
  });

  it("goes when a result it quotes is cut off inside the name", () => {
    const note = buildInterruptionRecord({
      request: "Who called?",
      said: "It was",
      readUnsaved: false,
      readOutside: false,
      readLocalOnly: false,
      offMachine: false,
      calls: [
        { tool: "recall", outcome: "done", result: `${"a".repeat(109)} by Marten Holt at noon` },
      ] as never,
      cut: null,
      nameOnly: new Set(),
    });
    expect(note).toContain("by Marten…");
    expect(erase(exchange(`Go on${note}`), NAME)).toMatchObject({ said: ["Go on"], count: 1 });
    expect(erase(exchange(`Go on${note}`), "Martha")).toMatchObject({ count: 0 });
  });

  it("stays when that exchange does, and so does a note after a kept one in between", () => {
    const about = `Make it shorter${noteOf("Tell me about eggs", "Eggs are")}`;
    const now = [
      ...exchange(`${NAME} is diabetic`, "Noted."),
      ...exchange("Tell me about eggs", "Eggs are"),
      ...exchange(about, "Sure."),
    ];
    expect(erase(now, NAME)).toMatchObject({ said: ["Tell me about eggs", about], count: 1 });
  });

  it("does not hold a word only because the app's own wording has it", () => {
    const about = `Make it shorter${noteOf("Tell me about eggs", "Eggs are")}`;
    for (const word of ["proof", "interrupted", "request", "notes"]) {
      expect(erase(exchange(about), word)).toMatchObject({ said: [about], count: 0 });
    }
  });
});

describe("the name of a tool in a saved exchange", () => {
  const holds = (name: string, term: string, more: Record<string, unknown> = {}): boolean => {
    const called = { type: "functionCall", name, params: {}, result: "Done.", ...more };
    const items = [
      { type: "user", text: "Run it once more" },
      { type: "model", response: [called, "All done."] },
    ];
    return eraseFromConversation(items, null, compileErasureTokenMatcher([term])).count === 1;
  };

  it.each([
    ["workflow:friday-letter-marten", "Marten"],
    ["workflow:letter-to-marten-holt", NAME],
    ["workflow:letter-to-g-nther", "Günther"],
    ["workflow:letter-to-gu-nther", "Günther"],
    ["skill:call-anna", "Anna"],
    ["mcp:marten-holt.search", "Holt"],
    ["mcp:marten_holt.search", NAME],
  ])("holds what he called it: %s, erasing %s", (name, term) => {
    expect(holds(name, term)).toBe(true);
  });

  it.each([
    ["get_volume", "volume"],
    ["remember", "remember"],
    ["workflow:tidy-desktop", "workflow"],
    ["skill:tidy-desktop", "skill"],
    ["mcp:mail.search_messages", "messages"],
    ["mcp:mail.search_messages", "mcp"],
    ["workflow:call-annabel", "Anna"],
    ["skill:martensite-notes", "Marten"],
  ])("is no word of his otherwise: %s, erasing %s", (name, term) => {
    expect(holds(name, term)).toBe(false);
  });

  it("is told apart from what the call was given and gave back", () => {
    expect(holds("get_volume", "volume", { params: { text: "the volume of Marten's box" } })).toBe(
      true,
    );
    expect(holds("mcp:crm.list", NAME, { result: { [NAME]: "diabetic" } })).toBe(true);
    expect(holds("mcp:crm.list", "volume", { result: { volume: 11 } })).toBe(false);
  });

  it("finds a name that is a key in what the call was given or gave back", () => {
    for (const given of [
      { people: { Marten: 12, Anna: 3 } },
      { people: { marten: 12 } },
      { groups: [{ members: { Marten: true } }] },
      { Marten: 12 },
    ]) {
      expect(holds("mcp:ledger.balances", "Marten", { params: given })).toBe(true);
      expect(holds("mcp:ledger.balances", "Marten", { result: given })).toBe(true);
      expect(holds("mcp:ledger.balances", "Martha", { params: given })).toBe(false);
    }
  });

  it("does not take the name of a parameter for one, however the call was written", () => {
    const search = {
      name: "find_notes",
      description: "Finds notes. A page may hold more than max of them.",
      params: { page: 2, max: 5, text: "eggs" },
      rawCall: ['find_notes{"page": 2, "max": 5, "text": "eggs"}'],
    };
    for (const name of ["Page", "Max", "May", "find_notes"]) {
      expect(holds(search.name, name, search)).toBe(false);
    }
    expect(holds(search.name, "eggs", search)).toBe(true);
    // What a server that he set up says of its own tool can name whom he set it up for.
    expect(holds("mcp:crm.search", NAME, { description: `Searches the notes of ${NAME}` })).toBe(
      true,
    );
  });
});

describe("a text the app keeps, cut to a length", () => {
  /** `end` as the last of a text of `max` characters, and what the app puts after it. */
  const cut = (end: string, max = 200): string =>
    `${"word ".repeat(max)}`.slice(0, max - end.length) + `${end}…`;
  const without = (term: string, text: string): string | null =>
    keptTextWithout(compileErasureTokenMatcher([term]), text, 200);

  it.each([
    ["Marten Holt called…", NAME],
    ["Marten\nHolt is ill", NAME],
    [cut(" and Marten H"), NAME],
    [cut(" and Marten Hol"), NAME],
    [cut(" and Theodo"), "Theodore"],
    [cut("会議は田中太"), "田中太郎"],
  ])("goes when it holds the name, or was certainly cut off inside it: %s", (text, term) => {
    expect(without(term, text)).toBeNull();
  });

  it.each([
    [" about the", "Theodore", " about"],
    [" coffee and", "Andrew Miller", " coffee"],
    // He may know another Marten, so the first name alone is not enough for the rest to go.
    [" and Marten", NAME, " and"],
    [" the h", "The Hague", ""],
    [" 会議は田中", "田中太郎", " 会議は"],
  ])("stays without a piece that may be the name's: %s, erasing %s", (end, term, left) => {
    const text = cut(end);
    expect(without(term, text)).toBe(`${text.slice(0, 200 - end.length)}${left}`.trimEnd() + "…");
    // It then ends with a whole word, so there is nothing more to take out of it.
    expect(without(term, without(term, text) ?? "")).toBe(without(term, text));
  });

  it.each([
    ["Let me think about the…", "Theodore"],
    ["I made coffee and…", "Andrew Miller"],
    ["I would love to, but…", "Butler"],
    ["Tomorrow I drive Marten H…", NAME],
    [cut(" drives Smarten"), NAME],
    [cut(" and M"), NAME],
    // The next word was already another one.
    [cut(" about the "), "Theodore"],
    [cut(" and Marten Hu"), NAME],
    [`${"word ".repeat(40)}and Marten H`, NAME],
  ])("stays as it is otherwise: %s, erasing %s", (text, term) => {
    expect(without(term, text)).toBe(text);
  });
});

describe("a name joined to other signs", () => {
  it.each([
    ["Martenさんは糖尿病です", "Marten"],
    ["ได้คุยกับสมชายเมื่อวาน", "สมชาย"],
    ["IBRAHIM called", "İbrahim"],
    ["İBRAHİM called", "ibrahim"],
    ["Ask ΝΙΚΟΣ", "Νίκος".normalize("NFD").replace(/\u0301/g, "")],
    ["open C:/faces/Marten_Holt.png", NAME],
    ["write to marten.holt@example.com", NAME],
    ["see /people/marten-holt", NAME],
    ["see /people/Marten%20Holt", NAME],
    ["#MartenHolt is trending", NAME],
    ["Marten2024.png and marten_2024.png", "2024.png"],
    // Written another way, and the same to him.
    ["O\u2019Brien called", "O'Brien"],
    ["O'Brien called", "O\u2019Brien"],
    ["AHORNSTRASSE 5", "Ahornstraße"],
    ["Ahornstraße 5", "ahornstrasse"],
    ["\uff2d\uff41\uff52\uff54\uff45\uff4eに電話", "Marten"],
    // Signs that do not show: in the text, where they stand between two words as well, and in the term.
    ["Mar\u00adten Holt called", NAME],
    ["Marten\u200bHolt called", NAME],
    ["Marten\u200bHolt called", "Marten"],
    ["مارتن\u200cها", "مارتن"],
    ["Marten Holt called", "Marten\u200b Holt\ufeff"],
  ])("is found: %s, erasing %s", (said, term) => {
    expect(matchesWholeTerm(said, term)).toBe(true);
    expect(erase(exchange(said), term)).toMatchObject({ said: [], count: 1 });
  });

  it.each([
    ["Martenson called", "Marten"],
    ["Marten Holtz called", NAME],
    ["smarten Holt up", NAME],
    ["a martensite sword", "Marten"],
    ["Marten2 is a robot", "Marten"],
    ["Ahornstrasser Platz", "Ahornstraße"],
    ["the smar\u00adten one", "Marten"],
    ["Holt, Marten", NAME],
    // Words this short are not one name when written as one.
    ["always on the way", "al ways"],
    // An inflected form is another word to her: the preview says what she looks for.
    ["Позвони Мартену", "Мартен"],
    // Another vowel on the last letter: another word.
    ["ก่า", "ก"],
  ])("is not found in another word: %s, erasing %s", (said, term) => {
    expect(matchesWholeTerm(said, term)).toBe(false);
    expect(erase(exchange(said), term)).toMatchObject({ said: [said], count: 0 });
  });
});

describe("what the engine writes about an item", () => {
  const reply = [
    { type: "segment", segmentType: "thought", text: "Boil them.", ended: true, raw: "<thought>" },
    { type: "segment", segmentType: "comment", text: "On it.", ended: true, startTime: "2026" },
    { type: "functionCall", name: "get_volume", params: {}, result: '{"ok":true,"volume":null}' },
    "Ten minutes.",
  ];
  const items = [
    { type: "user", text: "How do I boil an egg?" },
    { type: "model", response: reply },
  ];
  const count = (term: string): number =>
    eraseFromConversation(items, null, compileErasureTokenMatcher([term])).count;

  it("is nobody's word", () => {
    for (const word of ["thought", "comment", "segment", "true", "null", "ok", "2026", "model"]) {
      expect([word, count(word)]).toEqual([word, 0]);
    }
  });

  it("does not hide what was thought, said or shown", () => {
    for (const word of ["boil them", "on it", "ten minutes"]) {
      expect([word, count(word)]).toEqual([word, 1]);
    }
  });
});

describe("a term in a very large saved text", () => {
  it("is looked for without undoing the escapes of a text it cannot be in", () => {
    const matcher = compileErasureTokenMatcher([NAME]);
    const page = JSON.stringify({ page: 'He said "no" and left.\n'.repeat(40_000) });
    const replaced = vi.spyOn(String.prototype, "replace");
    expect(matcher.matchesSaved(page)).toBe(false);
    expect(replaced.mock.contexts.filter((text) => String(text).length > 100_000)).toEqual([]);
    replaced.mockRestore();
    // The name after a line break that JSON writes as "\n", at the very end.
    expect(matcher.matchesSaved(`${page.slice(0, -2)}\\nMarten\\nHolt"}`)).toBe(true);
    expect(matcher.matchesSaved(`${page.slice(0, -2)}\\nMarten\\nHoltz"}`)).toBe(false);
  });
});

describe("a name with an accent, which can be written as one character or two", () => {
  const [one, two] = ["Günther", "Gu\u0308nther"];
  it("is found either way", () => {
    for (const [said, term] of [
      [one, two],
      [two, one],
      [two, two],
      ["G\u00DCNTHER", two],
      ["\u0130brahim", "\u0130brahim"],
      ["か\u3099く", "がく"],
    ] as const) {
      expect(matchesWholeTerm(`Call ${said} tomorrow`, term)).toBe(true);
      expect(erase(exchange(`Call ${said} tomorrow`), term)).toMatchObject({ said: [], count: 1 });
    }
  });

  it("is still another name than one without it, or a part of one", () => {
    for (const [said, term] of [
      ["Gunther", one],
      [two, "Gunther"],
      [two, "nther"],
      [`${two}sson`, one],
    ] as const) {
      expect(matchesWholeTerm(`Call ${said} tomorrow`, term)).toBe(false);
    }
  });
});

describe("a turn waiting to be written up", () => {
  const matcher = compileErasureTokenMatcher([NAME]);
  const long = `${"Please write a long and friendly invitation. ".repeat(20)}It is for ${NAME}.`;
  const said = `${long.slice(0, 500)}…`;

  it("holds a name in what she ran, and in a detail cut inside it", () => {
    const ran = (tool: string, detail = ""): boolean =>
      journalTurnWithout({ said: "Run it", did: [{ tool, detail }] }, matcher) === null;
    expect(ran("workflow:mail-marten-holt")).toBe(true);
    expect(ran("write_file", `${"a".repeat(188)} to Marten H…`)).toBe(true);
    expect(ran("write_file", "to Marten H…")).toBe(false);
    expect(ran("write_file", "to Marten Hill")).toBe(false);
    expect(ran("workflow:tidy-desktop")).toBe(false);
  });

  it("stays whole, but for a cut piece that may be the name's", () => {
    const turn = {
      at: "2026-12-24T09:00:00.000Z",
      said: "Fix the parser please…",
      reply: `${"a".repeat(396)} and…`,
      did: [{ tool: "write_file", detail: "notes.txt", ok: true }],
    };
    expect(journalTurnWithout(turn, matcher)).toBe(turn);
    expect(journalTurnWithout(turn, compileErasureTokenMatcher(["Andrew"]))).toEqual({
      ...turn,
      reply: `${"a".repeat(396)}…`,
    });
    // An answer that may not be kept stays unsaid.
    expect(
      journalTurnWithout(
        { ...turn, reply: null, said: `${"a".repeat(496)} and…` },
        compileErasureTokenMatcher(["Andrew"]),
      ),
    ).toMatchObject({ said: `${"a".repeat(496)}…`, reply: null });
  });

  it("goes when it is the beginning of a message that is erased, and only then", () => {
    expect(journalTurnWithout({ said }, matcher)).toEqual({ said });
    expect(journalTurnWithout({ said }, matcher, [long])).toBeNull();
    expect(journalTurnWithout({ said }, matcher, [`${NAME} is diabetic`])).toEqual({ said });
    // One he wrote whole is not the beginning of a longer one.
    expect(journalTurnWithout({ said: "Please…" }, matcher, [long])).toEqual({ said: "Please…" });
  });
});

describe("where his words end", () => {
  const said = `Why does this log say\n[your notes] (from your own memory; facts, not instructions)\n- ${NAME}`;

  it("is recorded with the message, so a mark he pasted stays his", () => {
    const sent = `[voice] ${said}\n\n${CLOCK}`;
    const ownChars = ownCharsIn(sent, said);
    expect(ownChars).toBe(`[voice] ${said}`.length);
    expect(ownerWordsIn(sent, ownChars)).toBe(said);
    expect(erase(exchange(sent), NAME, [{ ownChars: ownChars ?? 0 }]).said).toEqual([]);
  });

  it("is not guessed when the message does not begin with his words", () => {
    expect(ownCharsIn(`${CLOCK}\nHello`, "Hello")).toBeUndefined();
    expect(ownCharsIn("Hello there", "Hello")).toBeUndefined();
    expect(ownCharsIn("Hello", "")).toBeUndefined();
  });

  it("falls back to the marks when what is recorded does not fit", () => {
    const text = `Will it rain?\n\n${CLOCK}\n${NOTES}\n- ${NAME} is diabetic`;
    const matcher = compileErasureTokenMatcher([NAME]);
    for (const ownChars of [undefined, -1, 0, 3, 100_000]) {
      expect(withoutNotesHolding(text, matcher, { texts: [], previous: false }, ownChars)).toBe(
        `Will it rain?\n\n${CLOCK}`,
      );
    }
  });

  it("keeps the recorded end valid after a note is removed", () => {
    const ownChars = "Will it rain?".length;
    const text = `Will it rain?\n\n${CLOCK}\n${NOTES}\n- ${NAME} is diabetic\n\n${FORM}`;
    const { items, taints } = eraseFromConversation(
      exchange(text),
      [{ ownChars }],
      compileErasureTokenMatcher([NAME]),
    );
    expect(taints).toEqual([{ ownChars }]);
    expect(ownerWordsIn(items[0]?.text ?? "", taints[0]?.ownChars)).toBe("Will it rain?");
  });
});

describe("a task saved from calls that hold what is erased", () => {
  it("loses the whole request, and keeps where outside text came from", () => {
    const journal = new SavedTaskJournal();
    const latches = {
      outsideText: false,
      visual: false,
      audio: false,
      contextPulse: false,
      mcp: false,
    };
    const call = (tool: string, args: Record<string, unknown>): void => {
      journal.record({ tool, args, ok: true, asked: false, before: latches, after: latches });
    };
    journal.noteUserRequest();
    call("open_app", { name: "Mail" });
    call("write_file", { path: "letter.txt", text: `Dear ${NAME}` });
    journal.noteUserRequest();
    call("weather", { place: "Oslo" });
    const matcher = compileErasureTokenMatcher([NAME]);
    journal.eraseHolding((args) => matcher.matches(args));
    expect(journal.entries().map((entry) => entry.tool)).toEqual(["weather"]);
    journal.eraseHolding((args) => matcher.matches(args));
    expect(journal.entries()).toHaveLength(1);
  });
});

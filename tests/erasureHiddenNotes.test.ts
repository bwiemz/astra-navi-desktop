import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { ownCharsIn, ownerWordsIn, withoutNotesHolding } from "../src/core/erasureHiddenNotes.ts";
import { eraseFromConversation } from "../src/core/erasureLiveSurfaces.ts";
import { compileErasureTokenMatcher } from "../src/core/memory/policy.ts";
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
      expect(withoutNotesHolding(text, matcher, [], ownChars)).toBe(`Will it rain?\n\n${CLOCK}`);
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

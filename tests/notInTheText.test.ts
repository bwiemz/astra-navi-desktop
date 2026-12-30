import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { noteOnWhatIsNotInTheText, notInTheText, withWhatIsNotWritten } from "../src/core/runtimeTruth/notInTheText.ts";
import { brainOnServer } from "./helpers/brainOnServer.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";
import { TEXTS_WITH_FIGURES, TODAY } from "./helpers/textsWithFigures.ts";

/**
 * On a real computer one of ten answers on the minutes of a meeting began with its date, "24 December
 * 2026". The minutes gave none. What she says of a document was compared with nothing.
 */

const missingIn = (said: string, text: string, asked = "What does the text say?"): string[] =>
  notInTheText(said, { text, request: asked, others: () => asked, now: TODAY, isAllOnIt: true });

describe.each(Object.entries(TEXTS_WITH_FIGURES))("a date or a sum in what she says of the text: %s", (_, { text, right, wrong }) => {
  it.each(right.map(([said, asked]) => ({ said, asked })))("is let be where the text gives it, or it follows from what the text gives: $said", ({ said, asked }) => {
    expect(missingIn(said, text, asked)).toEqual([]);
  });

  it.each(wrong.map(([said, missing, asked]) => ({ said, missing, asked })))("is noticed where nothing gives it: $said", ({ said, missing, asked }) => {
    expect(missingIn(said, text, asked)).toEqual(missing);
  });
});

/** Thirty points with a person, a sum and a weekday each. The meeting itself has no date. */
describe("minutes that name a weekday in every point", () => {
  const { text = "" } = TEXTS_WITH_FIGURES.yearlyMinutes ?? {};
  const missing = (said: string): boolean => missingIn(said, text, "What was agreed?").length > 0;
  const tens = Array.from({ length: 146 }, (_, at) => 50 + at * 10).filter((sum) => !text.includes(` ${sum} euros`));

  it("give no day of the meeting, whichever she names", () => {
    const days = Array.from({ length: 31 }, (_, at) => at + 1);
    expect(days.filter((day) => !missing(`The meeting was on ${day} December 2026.`))).toEqual([]);
    expect(days.filter((day) => !missing(`The yearly meeting is on ${day} January 2027.`))).toEqual([]);
    expect(missingIn("The minutes of 24 December 2026 have thirty points.", text)).toEqual(["24 December 2026"]);
  });

  it("give the day by which a point is to be done, where she says which point", () => {
    expect(missing("Deniz sees to the garden beds by Friday, 8 January 2027.")).toBe(false);
    expect(missing("Today is 29 December 2026, and the garden beds are due in ten days, on 8 January.")).toBe(false);
  });

  it("do not make every sum right that stands beside a name", () => {
    expect(tens).toHaveLength(119);
    expect(tens.filter((sum) => missing(`Ana reported ${sum} euros.`)).length).toBeGreaterThanOrEqual(100);
    expect(tens.filter((sum) => missing(`The garden beds cost ${sum} euros.`)).length).toBeGreaterThanOrEqual(110);
  });
});

/** She names points of those minutes and adds them up. */
describe("the total of the points that she names", () => {
  const { text = "" } = TEXTS_WITH_FIGURES.yearlyMinutes ?? {};
  const points = [...text.matchAll(/Point (\d+): (?:the )?([^.]+)\. [^.]*?(\d+) euros/g)].map(([, number = "", what = "", sum = ""]) => ({ number, what, sum: Number(sum) }));
  const listed = (some: readonly string[]): string => `${some.slice(0, -1).join(", ")} and ${some.at(-1)}`;
  const picks = Array.from({ length: 24 }, (_, at) => Array.from({ length: 2 + (at % 4) }, (_, step) => (at * 7 + step * 11) % 30));
  const askedAndSaid = (pick: readonly number[], off: number): [asked: string, said: string][] => {
    const some = pick.flatMap((at) => points[at] ?? []);
    const total = some.reduce((sum, point) => sum + point.sum, off);
    const byName = listed(some.map(({ what }) => `the ${what}`));
    const byNumber = listed(some.map(({ number }) => number));
    return [
      [`How much do points ${byNumber} cost together?`, `Altogether ${byName} cost ${total} euros.`],
      [`How much do ${byName} cost together?`, `Together they cost ${total} euros.`],
      [`How much do points ${byNumber} cost together?`, `Points ${byNumber} come to ${total} euros in total.`],
    ];
  };
  const isNamed = ([asked, said]: [string, string]): boolean => missingIn(said, text, asked).length > 0;

  it("is let be when it is right, however he asked", () => {
    expect(points).toHaveLength(30);
    expect(picks.flatMap((pick) => askedAndSaid(pick, 0)).filter(isNamed)).toEqual([]);
  });

  it("is noticed when it is not", () => {
    const wrong = picks.flatMap((pick, at) => askedAndSaid(pick, [10, 20, -10, 50, -30][at % 5] ?? 0));
    expect(wrong.filter(isNamed).length).toBeGreaterThanOrEqual(0.85 * wrong.length);
  });
});

describe("what the first tries on a real computer let through", () => {
  const minutes = TEXTS_WITH_FIGURES.yearlyMinutes?.text ?? "";
  const more = `${minutes}\n\nPoint 31: the next meeting. It is on the second Tuesday of March.\nPoint 32: the bill of the plumber. It is to be paid by Friday of next week.`;

  it("is a day of another week than the text says", () => {
    expect(missingIn("The bill of the plumber is due on Friday, 8 January 2027.", more)).toEqual([]);
    expect(missingIn("The bill of the plumber is due on 1 January 2027.", more)).toEqual(["1 January 2027"]);
    expect(missingIn("Exactly January 1, 2027, which is three days from now.", more, "On which date is the bill of the plumber due?")).toEqual(["January 1, 2027"]);
  });

  it("is a day that is the second Tuesday of last year's March", () => {
    expect(missingIn("The next meeting is on March 9.", more)).toEqual([]);
    expect(missingIn("The second Tuesday of March 2026 is March 10.", more)).toEqual(["March 10"]);
  });

  it("is a day said with \"would be\" or \"may\"", () => {
    expect(missingIn("That would be March 10, 2027.", more, "When is the next meeting?")).toEqual(["March 10, 2027"]);
    expect(missingIn("Running may resume on 20 May 2027.", "No running until 3 months after 2 November 2026.")).toEqual(["20 May 2027"]);
    expect(missingIn("A new piano may cost 3,000 euros.", more)).toEqual([]);
  });

  it("is the price of a taxi, which is no tax", () => {
    const mail = "Tom, I gave you £20 in cash at the table, don't forget. And I paid the taxi home for Tom, Rosa and me, £22.50.\nThe bill was £186.40, that's £46.60 each.";
    expect(missingIn("The taxi was £17.20.", mail, "How much was the taxi?")).toEqual(["£17.20"]);
    expect(missingIn("The taxi was £22.50, so £7.50 each for the three of you.", mail, "How much was the taxi?")).toEqual([]);
  });
});

describe("a later answer without a new look", () => {
  const minutes = TEXTS_WITH_FIGURES.yearlyMinutes?.text ?? "";
  const user = (text: string) => ({ type: "user" as const, text });
  const model = (...response: (string | { type: "functionCall"; name: string; params: unknown; result: unknown })[]) => ({ type: "model" as const, response });
  const read = { type: "functionCall" as const, name: "read_file", params: { path: "/home/alex/yearly.txt" }, result: `[QUARANTINED_DATA source=file ref=/home/alex/yearly.txt]\n${minutes}\nPoint 31: the next meeting. It is on the second Tuesday of March.` };
  const noteOn = (reply: string, request: string, first = "The minutes have 31 points."): string | null =>
    noteOnWhatIsNotInTheText(reply, {
      history: [user("What does yearly.txt say?"), model(read, first), user(request), model(reply)] as never,
      instructions: () => "",
      request,
      language: "en",
    });

  it("is on what he asked about, though it says no more than the sum", () => {
    for (const reply of ["165 euros.", "It is 165 euros."]) expect(noteOn(reply, "What does the old piano cost?")).toBe("I can't find 165 euros in the text I read, so please check that.");
    expect(noteOn("It is 160 euros.", "What does the old piano cost?")).toBeNull();
  });

  it("goes on from what she said before, where his question says nothing itself", () => {
    const before = "The next meeting is on the second Tuesday of March.";
    expect(noteOn("That would be 10 March 2027.", "On which date is that exactly?", before)).toContain("10 March 2027");
    expect(noteOn("That would be 9 March 2027.", "On which date is that exactly?", before)).toBeNull();
  });

  it("is on something else where he asks something else", () => {
    expect(noteOn("It is 300 euros.", "How much is 15 % of 2,000 euros?")).toBeNull();
    expect(noteOn("In 1912, on 15 April 1912.", "When did the Titanic sink?")).toBeNull();
    expect(noteOn("It costs about 900 euros.", "What does a flight to Tokyo cost?")).toBeNull();
  });

  it("gets no second line where she wrote one herself", () => {
    expect(noteOn("It costs 165 euros. I cannot find this in the file I read, so please check that.", "What does the old piano cost?")).toBeNull();
  });
});

describe("a day named by the week of the year", () => {
  const plan = "Status, 29. Dezember 2026\nDatenübernahme fertig: KW 2, Mittwoch\nGo-live: KW 9, Montag";
  it("is the day of that week and no other", () => {
    expect(missingIn("Der Go-live ist am Montag der KW 9, das ist der 1. März 2027.", plan)).toEqual([]);
    expect(missingIn("Die Datenübernahme ist am 13. Januar 2027 fertig.", plan)).toEqual([]);
    expect(missingIn("Die Datenübernahme ist am 20. Januar 2027 fertig.", plan)).toEqual(["20. Januar 2027"]);
  });

  it("is not read from a price per week", () => {
    expect(missingIn("Yoga is on Friday, 8 January 2027.", "Yoga on Fridays, per week 10 euros.")).toEqual([]);
  });
});

describe("a sentence that denies something else", () => {
  it("gives its day all the same", () => {
    const hall = "The kitchen will be refitted next summer.\nThe hall costs 60 euros an evening.";
    expect(missingIn("The kitchen will be refitted from 19 July 2027, so you can't use it then.", hall)).toEqual(["19 July 2027"]);
    expect(missingIn("The text does not say that it opens on 19 July 2027.", hall)).toEqual([]);
  });
});

describe("a Japanese sum of both kinds of digits", () => {
  it("is read as one number", () => {
    expect(missingIn("上限は29万8,000円です。", "月給:23万5,000円~298,000円")).toEqual([]);
    expect(missingIn("上限は28万9,000円です。", "月給:23万5,000円~29万8,000円")).toEqual(["28万9,000円"]);
  });
});

describe("a sum that she misread", () => {
  const PLANS = "Meal plans per semester: 14 a week $2,185, 10 a week $1,865.\nBooks: about $300. Printing: $180.";

  it("is noticed, though some calculation comes to it", () => {
    // 1,865 - 180
    expect(missingIn("The 10-meal plan is $1,685.", PLANS)).toEqual(["$1,685"]);
    expect(missingIn("The 14-meal plan is $2,785.", PLANS)).toEqual(["$2,785"]);
  });

  it("is not every sum that looks like one of the text", () => {
    // 1,865 + 300, one digit away from 2,185
    expect(missingIn("The books and the smaller of the meal plans make $2,165.", PLANS)).toEqual([]);
    expect(missingIn("The rent goes up by $100, to $1,350.", "The rent is $1,250. From May it is $100 more.")).toEqual([]);
  });
});

describe("what the reader noted of a text", () => {
  const content = "Minutes of the board meeting. The garden beds cost 840 euros so far.";

  it("names below it what the text itself does not have", () => {
    const notes = "Minutes of a board meeting on 24 December 2026.\n- The garden beds cost 640 euros so far.";
    const told = withWhatIsNotWritten(notes, content);
    expect(told.startsWith(`${notes}\n`)).toBe(true);
    expect(told.slice(notes.length)).toContain("24 December 2026; 640 euros");
  });

  it("stays as it is where the text has it all, or where he said it himself", () => {
    const notes = "Minutes of a board meeting. The garden beds cost €840.";
    expect(withWhatIsNotWritten(notes, content)).toBe(notes);
    const his = "Minutes of the board meeting on 24 December 2026.";
    expect(withWhatIsNotWritten(his, content, "What was said in the meeting on 24 December?")).toBe(his);
  });
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const MINUTES = "Minutes of the board meeting, 6 PM to 10 PM.\n1. The hall rent is 60 euros, Deniz sees to it by Monday.\n2. The garden beds cost 840 euros so far, Hana sees to them by Friday.\n";
const NOTE = /I can't find ([^.]+) in the text I read, so please check (?:that|those)\.$/;

/** A talk in which she reads the minutes for his first message, and what he sees below each answer. */
async function talk(answers: string[], options: { ask?: string; notes?: string; language?: "ja" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "astra-minutes-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "minutes.txt");
  await writeFile(path, MINUTES);
  const read = { id: "c1", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path }) } };
  const steps = [{ message: { content: null, tool_calls: [read] }, finish_reason: "tool_calls" }, ...answers.map((content) => ({ message: { content }, finish_reason: "stop" }))];
  let at = 0;
  const emit = (event: { type: string; request?: { id: string } }): void => {
    if (event.type === "permission" && event.request) here.brain.answerPermission(event.request.id, "allow");
  };
  const quarantinedReader = { summarizeUntrusted: () => Promise.resolve({ ok: true, summary: options.notes }) };
  const here = await brainOnServer({
    deps: { emit, ...(options.notes === undefined ? {} : { quarantinedReader }) } as never,
    server: { answer: () => steps[at++] ?? { message: { content: "There is no step left." }, finish_reason: "stop" } },
    ...(options.language ? { config: { language: options.language } } : {}),
  });
  cleanups.push(here.close);
  const shown: string[] = [];
  for (const [turn] of answers.entries()) {
    await here.say(turn === 0 ? (options.ask ?? `What does ${path} say?`) : "And what else does it say?");
    shown.push(here.brain.replyText);
  }
  const { engine } = (here.brain as unknown as { deps: { engine: { getHistory: () => unknown[] } } }).deps;
  return { shown, kept: JSON.stringify(engine.getHistory()) };
}

describe("her answer on a file that she read", () => {
  const RIGHT = "It is the minutes of the board meeting. The garden beds cost 840 euros so far, and Hana sees to them by Friday.";

  it("has a line below it that names what the file does not have, and keeps all her sentences", async () => {
    const said = "It is the minutes of the board meeting on 24 December 2026. The garden beds cost 640 euros so far.";
    const { shown, kept } = await talk([said]);
    expect(shown[0]?.startsWith(said)).toBe(true);
    expect(NOTE.exec(shown[0] ?? "")?.[1]).toBe("24 December 2026 or 640 euros");
    expect(kept).toContain("I can't find 24 December 2026");
  });

  it("has none where all of it is in the file", async () => {
    expect((await talk([RIGHT])).shown).toEqual([RIGHT]);
  });

  it("has it as well where he asks on without a new look, each time that she says it", async () => {
    const wrong = "The meeting was on 24 December 2026.";
    const { shown } = await talk([RIGHT, wrong, wrong]);
    expect(shown[0]).toBe(RIGHT);
    const told = `${wrong} I can't find 24 December 2026 in the text I read, so please check that.`;
    expect(shown.slice(1)).toEqual([told, told]);
  });

  it("has none for a date that he gave himself", async () => {
    const said = "The board meeting on 24 December 2026 was about the hall rent and the garden beds.";
    expect((await talk([said], { ask: "What does minutes.txt say? It is the meeting of 24 December." })).shown).toEqual([said]);
  });

  it("has it where the reader made it up, though its notes have it", async () => {
    const said = "The board meeting was on 24 December 2026.";
    const { shown } = await talk([said], { notes: "Minutes of a board meeting on 24 December 2026.\n- The garden beds cost 840 euros." });
    expect(shown[0]).toBe(`${said} I can't find 24 December 2026 in the text I read, so please check that.`);
  });

  it("has it in the language of the answer", async () => {
    const { shown } = await talk(["Das Protokoll ist von der Sitzung am 24. Dezember 2026. Die Beete kosten bisher 840 Euro."]);
    expect(shown[0]).toMatch(/In dem Text, den ich gelesen habe, finde ich 24\. Dezember 2026 nicht/);
  });
});

describe("the time that the comparison takes", () => {
  it.each<[string, (size: number) => [said: string, text: string]]>([
    ["a long text", (size) => ["The hall costs 61 euros and is due on 5 May 2027.", "On 3 April the hall cost 60 euros, 1,200.50 in all. ".repeat(size)]],
    ["a long answer", (size) => ["The hall costs 61 euros and is due on 5 May 2027. ".repeat(size), "On 3 April the hall cost 60 euros."]],
    ["digits without end", (size) => [`The hall costs ${"1 200".repeat(size)} euros.`, `The hall ${"1,2.3'4 ".repeat(size)}`]],
    ["months without end", (size) => [`The hall ${"5 may 5 ".repeat(size)}`, `The hall ${"december ".repeat(size)}`]],
    ["code marks without end", (size) => [`The hall costs 61 euros. ${"```\n".repeat(size)}`, "The hall cost 60 euros."]],
    ["dates without end", (size) => ["The hall costs 61 euros and is due on 5 May 2027.", `The hall: ${"24 December ".repeat(size)}`]],
    ["dashes without end", (size) => [`The hall costs 61 euros ${"2026-12-".repeat(size)}`, "The hall cost 60 euros."]],
    ["one number without end", (size) => ["The hall costs 61 euros in total.", `The hall ${"20261224".repeat(size)}`]],
    ["steps without end", (size) => ["The hall is due on 5 May 2027.", `The hall: 3 April, ${"in 2 weeks and 3 days, ".repeat(size)}`]],
    ["a table without end", (size) => ["The hall costs 61.17 euros in total.", "The hall;3 April;60.50;12.25\n".repeat(size)]],
    ["notes in the talk", (size) => ["The hall costs 61 euros.", `The hall. ${"(Not in the text itself, so leave out or say so: ".repeat(size)}`]],
  ])("grows with %s and no faster", (name, make) => {
    expect(superLinear([measureGrowth(name, make, ([said, text]) => void missingIn(said, text), { small: 200, large: 800 }, 2)])).toEqual([]);
  });
});

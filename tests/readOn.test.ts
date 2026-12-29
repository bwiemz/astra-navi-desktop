import { describe, expect, it } from "vitest";
import type { ProviderCompletionRequest, ProviderResponse } from "../src/core/providers/types.ts";
import { QuarantinedReader } from "../src/core/quarantinedReader.ts";
import { askForItems, inRanges, numberedText, readEachItem, withoutCounts } from "../src/core/numberedItems.ts";
import { asksForAll, textAfter } from "../src/core/readOn.ts";

/**
 * "List all the points" on a page of notes with 30 of them: on a real computer the reader wrote up to
 * four notes on each, its list of 40 was full after point 9 to 11, and one answer of six was complete.
 */

const PEOPLE = "Ana Ben Cleo Dario Emil Fay Gus Hana Ivo Jun Kira Leo Mara Nils Ona Pit Quinn Rosa Sven Tara Uma Vito Wen Xaver Yara Zeno Alma Bruno Cora Dina".split(" ");
const THINGS =
  "insurance bakery printer garden roof invoices website festival library parking heating catering ladder newsletter camera piano kitchen budget training fence archive bicycle lighting windows choir museum harbour orchard railway theatre".split(" ");
const DAYS = "Monday Tuesday Wednesday Thursday Friday".split(" ");
const item = (at: number): string =>
  `${at + 1}. ${THINGS[at]}: ${PEOPLE[at]} takes care of the ${THINGS[at]} by ${DAYS[at % 5]}. The cost may be up to ${120 + at * 7} euros. ${PEOPLE[(at + 7) % 30]} checks the bill for it. ${"The group talked about this for a while and agreed in the end. ".repeat(5)}`;
const PAGE = `Notes of the meeting in the town hall\n\n${PEOPLE.map((_, at) => item(at)).join("\n\n")}\n`;

/** Goes through what it is given in order, with so many notes on each item, until its list is full. */
class ManyNotes {
  readonly locality = "local-gguf" as const;
  readonly id = "test";
  readonly given: string[] = [];
  readonly perItem: number;
  suspicious = false;
  failsFrom = Infinity;
  constructor(perItem: number) {
    this.perItem = perItem;
  }
  complete(request: ProviderCompletionRequest): Promise<ProviderResponse> {
    const [first] = request.messages;
    const said = first && "content" in first ? String(first.content) : "";
    this.given.push(said);
    if (this.given.length > this.failsFrom) return Promise.reject(new Error("gone"));
    const notes = [...said.matchAll(/^(\d+\. )?(\w+): (\w+) takes care of the \w+ by (\w+)\. The cost may be up to (\d+) euros\. (\w+) checks/gm)].flatMap(
      ([, , thing, who, day, cost, checker]) =>
        [
          `${who} was assigned to handle the ${thing} by ${day}.`,
          `The ${thing} may cost up to ${cost} euros.`,
          `${checker} was to check the ${thing} bill.`,
          `The group agreed on the ${thing} in the end.`,
        ].slice(0, this.perItem),
    );
    const answer = {
      summary: "Notes of a meeting.",
      containsSuspiciousInstructions: this.suspicious && this.given.length > 1,
      keyPoints: notes.slice(0, 40),
    };
    return Promise.resolve({ text: JSON.stringify(answer), provider: "openai", modelId: "m", locality: "local-gguf" } as unknown as ProviderResponse);
  }
}

async function read(model: ManyNotes, question: string, content = PAGE, more: { maxContentChars?: number } = {}) {
  const reader = new QuarantinedReader({ client: model as never });
  return reader.summarizeUntrusted({ source: "file", sourceRef: "/notes.txt", content, question, ...more });
}

const missing = (summary: string): string[] => THINGS.filter((thing) => !summary.includes(thing));
const NOT_COMPLETE = "a list made from them is not complete";

describe("a full list of a long text", () => {
  it.each([1, 2, 3, 4])("holds every item with %d notes on each", async (perItem) => {
    const model = new ManyNotes(perItem);
    const result = await read(model, "List all the points in notes.txt.");
    expect(result.ok).toBe(true);
    expect(missing(result.summary)).toEqual([]);
    expect(result.summary).not.toContain(NOT_COMPLETE);
    expect(result.endsEarly ?? false).toBe(false);
    // One note alone has no cost in it, so those items are read once more.
    expect(model.given).toHaveLength([2, 2, 3, 4][perItem - 1] ?? 0);
    // Each reading has only what was not read before, and hardly anything twice.
    const lengths = model.given.map((said) => said.length);
    if (perItem > 1) expect(lengths).toEqual([...lengths].sort((a, b) => b - a));
    expect(result.data?.keyPoints.length).toBeLessThanOrEqual(30 * perItem);
  });

  it("reads once where he asks for one thing, and says that the notes stop early", async () => {
    const model = new ManyNotes(4);
    const result = await read(model, "Who takes care of the roof?");
    expect(model.given).toHaveLength(1);
    expect(result.summary).toContain(NOT_COMPLETE);
    expect(result.summary).toContain("The text itself is not cut off.");
  });

  it("says that the list is not complete where reading on fails", async () => {
    const model = new ManyNotes(4);
    model.failsFrom = 1;
    const result = await read(model, "List all the points in notes.txt.");
    expect(result.ok).toBe(true);
    // Four notes on each of the first ten items, put together to one.
    expect(result.data?.keyPoints).toHaveLength(10);
    expect(result.summary).toContain(NOT_COMPLETE);
    expect(result.summary).toContain("There is no note on 11 to 30: say so.");
  });

  it.each([1, 2, 3, 4])("reads a text without numbers to its end, with %d notes on each", async (perItem) => {
    const model = new ManyNotes(perItem);
    const result = await read(model, "List all the points in notes.txt.", PAGE.replaceAll(/^\d+\. /gm, ""));
    expect(missing(result.summary)).toEqual([]);
    expect(result.summary).not.toContain(NOT_COMPLETE);
    expect(result.summary).not.toContain("numbered items");
    expect(model.given.length).toBeLessThanOrEqual(perItem + 1);
  });

  it("stops after five readings, and never goes past what may be read", async () => {
    const model = new ManyNotes(4);
    const twice = `${PAGE}\n${PAGE.replaceAll(/^\d+\. /gm, "9. ")}`;
    const result = await read(model, "List all the points.", twice, { maxContentChars: 60_000 });
    expect(model.given.length).toBeLessThanOrEqual(5);
    expect(result.summary).toContain(NOT_COMPLETE);
    const short = new ManyNotes(4);
    const cut = await read(short, "List all the points.", PAGE, { maxContentChars: 6_000 });
    expect(cut.summary).toContain("6000 characters of a longer text");
    expect(cut.summary).not.toContain("theatre");
  });

  it("keeps a warning from any of the readings", async () => {
    const model = new ManyNotes(4);
    model.suspicious = true;
    expect((await read(model, "List all the points.")).data?.containsSuspiciousInstructions).toBe(true);
  });

  it("asks for one point of each item only where he wants all of them", async () => {
    const all = new ManyNotes(1);
    await read(all, "List all the points.");
    expect(all.given[0]).toContain("make one point of each item");
    const one = new ManyNotes(1);
    await read(one, "Who takes care of the roof?");
    expect(one.given[0]).toContain("Begin the points with all that the data says on that, word for word and complete");
    expect(one.given[0]).not.toContain("make one point of each item");
  });
});

/** What the reader made of 30 numbered points on the PC, and what each of them has to become. */
describe("a text that numbers its items", () => {
  const cost = (at: number): number => 60 + 30 * at;
  const body = (at: number): string =>
    `${PEOPLE[at]} reported that the costs so far are ${cost(at)} euros. ${PEOPLE[(at + 7) % 30]} asked whether it can wait until spring, but the group decided against that. ${PEOPLE[(at + 4) % 30]} will take care of it by ${DAYS[at % 5]} and tell the others how it went. If it gets more expensive, ${PEOPLE[(at + 5) % 30]} has to be asked first.`;
  const MEETING = `Notes of the club meeting on 12 May, 6 PM to 10 PM, in the old hall\n\n${THINGS.map((thing, at) => `Point ${at + 1}: the ${thing}. ${body(at)}`).join("\n\n")}\n\nThe next meeting is on 9 June at the lighthouse. Everybody brings cake.\n`;
  const itemsIn = (content: string): number[] => [...content.matchAll(/^Point (\d+):/gm)].map(([, digits]) => Number(digits) - 1);
  const note = (at: number): string => `The ${THINGS[at]}: ${PEOPLE[at]} reported costs of ${cost(at)} euros, ${PEOPLE[(at + 4) % 30]} takes care of it by ${DAYS[at % 5]}.`;
  const readWith = async (model: (content: string, again: boolean) => string[]): Promise<{ points: string[]; missing: number[]; given: string[] }> => {
    const given: string[] = [];
    const one = (content: string, again = false): { points: string[]; endsEarly: boolean } => {
      given.push(content);
      const all = model(content, again);
      return { points: all.slice(0, 40), endsEarly: all.length >= 40 };
    };
    const text = numberedText(MEETING);
    if (!text) throw new Error("its items were not found");
    return { ...(await readEachItem(text, one(MEETING), async (content, { again }) => one(content, again))), given };
  };

  it.each<[string, (content: string, again: boolean) => string[], number]>([
    ["one note on each", (content) => itemsIn(content).map((at) => `${at + 1}: ${note(at)}`), 1],
    ["its own words for the number", (content) => itemsIn(content).map((at) => `Point ${at + 1}: ${note(at)}`), 1],
    ["the date as the first point, and all numbers one too high", (content) => ["1: Meeting held 6 PM to 10 PM on 12 May.", ...itemsIn(content).map((at) => `${at + 2}: ${note(at)}`)], 1],
    [
      "four lines on each without a number, and remarks on the whole",
      (content) => [
        "Eighteen distinct items were discussed during the meeting.",
        ...itemsIn(content).flatMap((at) => [
          `The costs of the ${THINGS[at]} are ${cost(at)} euros so far.`,
          `${PEOPLE[(at + 7) % 30]} asked whether the ${THINGS[at]} can wait until spring.`,
          `${PEOPLE[(at + 4) % 30]} will take care of the ${THINGS[at]} by ${DAYS[at % 5]}.`,
          `If the ${THINGS[at]} gets more expensive, ${PEOPLE[(at + 5) % 30]} has to be asked.`,
        ]),
      ],
      4,
    ],
    ["one cost left out", (content) => itemsIn(content).map((at, _, all) => (at === 20 && all.length > 3 ? `21: The ${THINGS[at]}: it was talked about.` : `${at + 1}: ${note(at)}`)), 2],
    ["names and days left out", (content, again) => itemsIn(content).map((at) => `${at + 1}: ${again ? note(at) : `concerns the ${THINGS[at]} with costs of ${cost(at)} euros.`}`), 2],
    [
      "remarks on all of them below the list",
      (content) => [
        ...itemsIn(content).map((at) => `${at + 1}: ${note(at)}`),
        "All eight members of the choir were there.",
        "For each point, somebody reported the costs since autumn.",
      ],
      1,
    ],
    ["a dozen at a time", (content) => itemsIn(content).slice(0, 12).map((at) => `${at + 1}. ${note(at)}`), 3],
  ])("has each of them once, with its number and its cost, after %s", async (_, model, readings) => {
    const { points, missing: none, given } = await readWith(model);
    expect(none).toEqual([]);
    expect(points).toHaveLength(30);
    points.forEach((point, at) => {
      expect(point).toMatch(new RegExp(`^${at + 1}: `));
      expect(point).toContain(THINGS[at]);
      expect(point).toContain(`${cost(at)} euros`);
      if (at !== 20) for (const said of [PEOPLE[(at + 4) % 30], DAYS[at % 5]]) expect(point).toContain(said);
      expect(point).not.toMatch(/eight members|each point|Eighteen/);
    });
    expect(given).toHaveLength(readings);
    // An item is read again with its name, and never from the middle.
    for (const content of given.slice(1)) expect(content).toMatch(/^Point \d+: the /);
  });

  it("keeps what stands after the last item, and says which ones have no note", async () => {
    const tail = "The next meeting is on 9 June at the lighthouse.";
    expect((await readWith((content) => [...itemsIn(content).map((at) => `${at + 1}: ${note(at)}`), tail])).points.at(-1)).toBe(tail);
    const { points, missing: open } = await readWith((content) => itemsIn(content).filter((at) => at !== 6).map((at) => `${at + 1}: ${note(at)}`));
    expect(open).toEqual([7]);
    expect(points).toHaveLength(29);
  });

  it("is told apart from other numbers at the start of a line", () => {
    const numbers = (content: string): string => numberedText(content)?.items.map(({ number }) => number).join() ?? "none";
    for (const content of ["1. A\n 1. x\n 2. y\n2. B\n3. C", "## 1. Roof\ntext\n\n## 2. Door\ntext\n\n## 3. Wall", "1、屋根\n2、扉\n3、壁", "1 - roof\n2 - door\n3 - wall", "**1.** a\n**2.** b\n**3.** c"]) {
      expect(numbers(content), content).toBe("1,2,3");
    }
    for (const content of ["1. A\n1. x\n2. y\n2. B\n3. C", "10:30 start\n11:30 lunch\n12:30 end", "3.50 euros\n4.50 euros\n5.50 euros", "1. a\n2. b\n4. c", "1. a\n2. b", "", "hello\nworld"]) {
      expect(numbers(content), content).toBe("none");
    }
    expect(inRanges([7, 28, 29, 30])).toBe("7, 28 to 30");
    expect(inRanges([3, 4])).toBe("3, 4");
  });

  it("does not pass on how many the reader counted", () => {
    const text = numberedText(MEETING);
    if (!text) throw new Error("its items were not found");
    const without = (summary: string): string => withoutCounts(summary, text);
    expect(without("Minutes of a meeting (six to ten, 29 agenda items, plus some notes).")).toBe("Minutes of a meeting (six to ten, agenda items, plus some notes).");
    expect(without("Eighteen distinct items were discussed.")).toBe("Distinct items were discussed.");
    expect(without("Twenty-nine points were on the list.")).toBe("Points were on the list.");
    // What is right, and what the text itself says.
    expect(without("It has 30 numbered items on 12 May.")).toBe("It has 30 numbered items on 12 May.");
    expect(withoutCounts("Three points were put off.", { ...text, after: "Three points were put off." })).toBe("Three points were put off.");
    expect(askForItems({ numbers: [7], again: true })).toMatch(/^An earlier reading left out who does what/);
    expect(askForItems({ numbers: [7] })).toMatch(/^The data numbers its items/);
  });

  it("tells the reader which items there are, and her how many", async () => {
    const model = new ManyNotes(1);
    const { summary } = await read(model, "List all the points.");
    expect(model.given[0]).toContain("it holds these: 1 to 30.");
    expect(summary).toContain("The text has 30 numbered items, 1 to 30, and each has its note above.");
  });
});

describe("where the reader stopped", () => {
  it("goes on with the heading of what is still to be read", () => {
    const heading = (at: number): string => `The ${THINGS[at]}\n${PEOPLE[at]} reported the costs so far.\n${PEOPLE[at + 5]} looks after it until ${DAYS[at % 5]}.`;
    const text = [0, 1, 2, 3, 4, 5].map(heading).join("\n\n");
    expect(textAfter(text, ["The garden and the garden costs.", "The roof."])?.trimStart()).toMatch(/^The (?:garden|roof)\n/);
  });

  it("knows a wish for all of it", () => {
    for (const said of ["List all the points.", "Give me every task in it", "Nenne alle Punkte", "Liste tous les points", "Todos los puntos", "全部列出来", "すべての項目を教えて"]) {
      expect(asksForAll(said), said).toBe(true);
    }
    for (const said of ["Who takes care of the roof?", "What is it about?", "Summarize it", undefined]) expect(asksForAll(said), said).toBe(false);
  });

  it("is not misled by one point about something earlier or later", () => {
    const noted = [0, 1, 2, 3, 4].map((at) => `${PEOPLE[at]} takes care of the ${THINGS[at]} by ${DAYS[at % 5]}.`);
    const after = textAfter(PAGE, noted) ?? "";
    expect(after).toContain("5. roof:");
    expect(after).not.toContain("3. printer:");
    const astray = textAfter(PAGE, [...noted, "Zeno takes care of the choir and the museum."]) ?? "";
    expect(astray).toContain("6. invoices:");
  });

  it("does not guess where no point is found in the text", () => {
    expect(textAfter(PAGE, ["Quite another matter altogether.", "Yes."])).toBeUndefined();
    expect(textAfter(PAGE, [])).toBeUndefined();
    expect(textAfter("", ["Ana takes care of the insurance."])).toBeUndefined();
  });

  it("takes a long paragraph sentence by sentence, and Japanese text too", () => {
    const one = PEOPLE.map((who, at) => `${who} takes care of the ${THINGS[at]} by ${DAYS[at % 5]}.`).join(" ");
    const after = textAfter(one, ["Dario takes care of the garden.", "Emil takes care of the roof.", "Fay takes care of the invoices."]) ?? "";
    expect(after.trimStart()).toMatch(/^Fay takes care of the invoices/);
    const eastern = "田中さんは保険を担当します。\n鈴木さんは屋根を修理します。\n佐藤さんは図書館に連絡します。\n高橋さんは会場を予約します。";
    expect(textAfter(eastern, ["田中さんが保険を担当", "鈴木さんが屋根を修理", "佐藤さんが図書館に連絡"])).toContain("高橋さん");
  });

  it("stays quick on a text of 60,000 characters", () => {
    const long = `${"word another thing here, and more of it. ".repeat(1_500)}\n${PAGE}`;
    const started = performance.now();
    textAfter(long, ["Ana takes care of the insurance.", "Ben takes care of the bakery.", "Cleo takes care of the printer."]);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

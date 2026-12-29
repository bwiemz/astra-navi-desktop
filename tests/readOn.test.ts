import { describe, expect, it } from "vitest";
import type { ProviderCompletionRequest, ProviderResponse } from "../src/core/providers/types.ts";
import { QuarantinedReader } from "../src/core/quarantinedReader.ts";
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
    const notes = [...said.matchAll(/^(\d+)\. (\w+): (\w+) takes care of the \w+ by (\w+)\. The cost may be up to (\d+) euros\. (\w+) checks/gm)].flatMap(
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
    expect(model.given).toHaveLength([1, 2, 3, 4][perItem - 1] ?? 0);
    // Each reading has only what was not read before, and hardly anything twice.
    const lengths = model.given.map((said) => said.length);
    expect(lengths).toEqual([...lengths].sort((a, b) => b - a));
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
    expect(result.data?.keyPoints).toHaveLength(40);
    expect(result.summary).toContain(NOT_COMPLETE);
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

describe("where the reader stopped", () => {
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

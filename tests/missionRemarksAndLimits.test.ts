import { afterEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { parseEnv } from "node:util";
import { decomposeNaturalLanguageGoal } from "../src/core/goalMissionDecomposer.ts";
import { goalOnFile, goalResult } from "./helpers/missionGoalText.ts";
import { makeMissionRig, type MissionRig, runGoal } from "./helpers/missionGoalRun.ts";

/** What stands beside a step that was understood: a remark, a limit, a choice, or work that is no step. */

const inputsOf = (goal: string, name: string): unknown => decomposeNaturalLanguageGoal({ goal }).nodes.find((n) => n.scopedInputs?.[name])?.scopedInputs?.[name];
const NOTES = "Buy milk\nCall Ben\n";
const rigs: MissionRig[] = [];
const rigWith = (files: Readonly<Record<string, string>>): MissionRig => {
  const rig = makeMissionRig({ files });
  rigs.push(rig);
  return rig;
};
afterEach(async () => {
  for (const rig of rigs.splice(0)) {
    await rig.pool?.getCowRegistry().discardAllPending();
    rmSync(rig.base, { recursive: true, force: true });
  }
});

describe("a sentence beside a step that is understood", () => {
  it.each([
    "The shop was closed on Monday.",
    "My daughter wrote this list.",
    "I hope that is enough.",
    "Yesterday the tests failed.",
    "Tomorrow we have guests.",
    "Violets are purple, not blue.",
    "This is really urgent!",
    "The printer hates long words.",
    "My son set it to bread.",
    "My brother ran npm test yesterday.",
  ])("is a remark, and does not stop it: %s", (said) => {
    for (const goal of [`Replace milk with bread in notes.txt. ${said}`, `${said} Replace milk with bread in notes.txt.`]) {
      expect(goalOnFile(goal, "notes.txt", NOTES), goal).toBe("Buy bread\nCall Ben\n");
      expect(inputsOf(goal, "remarks"), goal).toEqual([said.replace(/[.!]$/, "")]);
    }
  });

  it.each(["because the shop was closed", ", so the list is right again", "and I hope that is enough", "since my daughter is allergic", ", as my boss wants it that way", "before I print it"])("may hang on the step: %s", (said) => {
    expect(goalOnFile(`Replace milk with bread in notes.txt${said.startsWith(",") ? "" : " "}${said}`, "notes.txt", NOTES)).toBe("Buy bread\nCall Ben\n");
  });

  it.each([
    "Restart the server.",
    "Undo it if it looks bad.",
    "Remind me tomorrow.",
    "Keep a backup.",
    "You should translate the rest.",
    "You must call Ben.",
    "The mistake is on line 2.",
    "If Ben is at home, stop.",
    "b.txt too.",
    "Wait, forget that.",
  ])("stops it when it asks for work, or says where or when: %s", (said) => {
    expect(goalOnFile(`Replace milk with bread in notes.txt. ${said}`, "notes.txt", NOTES)).toMatch(/^REFUSED \S/);
  });

  it.each(["Only the drinks.", "Only this one line.", "Ask me first.", "My sister changed milk to water in notes.txt.", "At most two changes.", "It has to be in uppercase.", "This is only about letter.txt.", "Ben must not be changed.", "The word milk has to stay.", "No need to test it."])("is asked about on the card when it may limit the step: %s", (said) => {
    const goal = `Replace milk with bread in notes.txt. ${said}`;
    expect(goalOnFile(goal, "notes.txt", NOTES)).toBe("Buy bread\nCall Ben\n");
    expect([...((inputsOf(goal, "limits") ?? []) as string[]), ...decomposeNaturalLanguageGoal({ goal }).negativeConstraints.unparsedNegativeClauses]).toEqual([said.replace(/\.$/, "")]);
  });

  it("is named on the card, and in the outcome", async () => {
    const rig = rigWith({ "notes.txt": NOTES });
    const { cards, mission } = await runGoal(rig, "Replace milk with bread in notes.txt. My daughter wrote this list.");
    expect(cards.map((card) => card.notes)).toEqual([['I read this as a remark, not as a step: "My daughter wrote this list".']]);
    expect(mission?.state).toBe("COMPLETED");
    expect(rig.read("notes.txt")).toBe("Buy bread\nCall Ben\n");
  });
});

describe("a remark next to an old text that stands in more than one place", () => {
  const CITIES = "name,city\nAnna,Berlin\nBen,Bonn\nClara,Berlin\n";

  it.each(["My sister Anna has moved.", "This is for now.", "Only this one line.", "It's about Anna."])("asks which one is meant: %s", (said) => {
    for (const goal of [`Replace Berlin with Potsdam in c.csv. ${said}`, `${said} Replace Berlin with Potsdam in c.csv.`]) {
      expect(goalOnFile(goal, "c.csv", CITIES)).toMatch(/^REFUSED "Berlin" stands on lines 2 and 4 of "c\.csv".* Which one do you mean\?/);
    }
  });

  it.each(["Replace every Berlin with Potsdam in c.csv. My sister Anna has moved.", "Replace Berlin with Potsdam everywhere in c.csv. My sister Anna has moved.", "Replace Berlin with Potsdam in c.csv. All of them have moved.", "Replace Berlin with Potsdam in c.csv."])("does not ask when all are meant: %s", (goal) => {
    expect(goalOnFile(goal, "c.csv", CITIES)).toBe(CITIES.replaceAll("Berlin", "Potsdam"));
  });

  it("does not ask when a line is named, or when there is one place", () => {
    expect(goalOnFile("Replace Berlin with Potsdam on line 2 of c.csv. My sister Anna has moved.", "c.csv", CITIES)).toBe(CITIES.replace("Berlin", "Potsdam"));
    expect(goalOnFile("Replace Bonn with Potsdam in c.csv. My brother Ben has moved.", "c.csv", CITIES)).toBe(CITIES.replace("Bonn", "Potsdam"));
  });
});

describe("the rest of the files", () => {
  const files = { "a.txt": "foo\n", "b.txt": "foo\n", "docs/c.txt": "foo\n" };

  it.each(["Nothing else.", "Nothing more.", "Leave the other files alone.", "The rest stays as it is.", "No other files in docs.", "Don't touch anything else in docs.", "Everything else is off limits.", "The other files are not to be changed."])("is what no step of the goal names: %s", (said) => {
    for (const goal of [`Replace foo with bar in a.txt. Replace foo with baz in docs/c.txt. ${said}`, `${said} Replace foo with bar in a.txt. Replace foo with baz in docs/c.txt.`]) {
      expect(goalResult(goal, files), goal).toEqual({ "a.txt": "bar\n", "b.txt": "foo\n", "docs/c.txt": "baz\n" });
    }
  });

  it("may follow in the same sentence", () => {
    for (const said of ["nothing else", "nothing more"]) expect(goalResult(`Replace foo with bar in a.txt and ${said}`, files), said).toEqual({ "a.txt": "bar\n", "b.txt": "foo\n", "docs/c.txt": "foo\n" });
  });

  it("is no word for one file", () => {
    expect(goalResult("Don't touch b.txt. Replace foo with bar in b.txt.", files)).toMatch(/^REFUSED .*forbids/);
    expect(goalResult("Do not touch anything in docs. Replace foo with bar in docs/c.txt.", files)).toMatch(/^REFUSED .*forbids/);
  });
});

describe("a part that wants an answer", () => {
  it.each(["Summarise what you did.", "Count the words.", "Explain the change.", "What does bread cost?"])("is named as not done: %s", async (said) => {
    const rig = rigWith({ "notes.txt": NOTES });
    const { cards, mission, last } = await runGoal(rig, `Replace milk with bread in notes.txt. ${said}`);
    expect([mission?.state, rig.read("notes.txt")]).toEqual(["COMPLETED", "Buy bread\nCall Ben\n"]);
    const told = `${last.message ?? ""} ${mission?.haltReason ?? ""}`;
    expect(told).toContain("The other steps are done.");
    expect(told).toContain("I did not do this part:");
    expect(told).not.toContain("All steps are done.");
    expect(cards[0]?.notes?.join(" ")).toMatch(/I will not do/);
  });

  it("is not, when the mission says it anyway", async () => {
    const rig = rigWith({ "notes.txt": NOTES });
    const { last } = await runGoal(rig, "Replace milk with bread in notes.txt and tell me when it is done.");
    expect(last.message).toContain("All steps are done.");
  });
});

describe("checking something with a command", () => {
  const commands = (goal: string): unknown[] => decomposeNaturalLanguageGoal({ goal }).nodes.flatMap((n) => n.scopedInputs?.["command"] ?? []);

  it.each([
    ["Check the types with npx tsc --noEmit", "npx tsc --noEmit"],
    ["Verify it with npm test", "npm test"],
    ["Test the page with npm run e2e", "npm run e2e"],
    ["Replace foo with bar in a.txt. Check it with npm test.", "npm test"],
  ])("runs that command: %s", (goal, command) => {
    expect(commands(goal)).toEqual([command]);
  });

  it.each(["Check the list with Ben", "Test the page with care", "Verify it with sudo rm -rf x"])("runs nothing that is no command: %s", (goal) => {
    expect(commands(goal)).toEqual([]);
  });
});

describe("a value in a .env file", () => {
  it.each(["abc\"def", "it's", "a#b", "a b", "back\\slash", "a\\nb", "$HOME", "x=y", "tab\\t"])("reads back exactly as it was asked for: %s", (value) => {
    const after = goalOnFile(`Set SECRET to \`${value}\` in a.env`, "a.env", "PORT=1\nSECRET=old\n");
    expect(parseEnv(after)).toEqual({ PORT: "1", SECRET: value });
  });

  it("is refused when no way to write it is read the same by every program", () => {
    expect(goalOnFile("Set SECRET to `a'b\"c` in a.env", "a.env", "SECRET=old\n")).toMatch(/^REFUSED I know no way to write/);
  });
});

describe("two settings in one sentence", () => {
  const INI = "[window]\nwidth=800\nheight=600\ntitle=Old\n";

  it.each([
    ["Set width to 1024 and height to 768 in app.ini", INI.replace("800", "1024").replace("600", "768")],
    ["Set width to 1024, height to 768 and title to Photos in app.ini", INI.replace("800", "1024").replace("600", "768").replace("Old", "Photos")],
    ['Set the title in app.ini to "Photos", the width to 1024, and the height to 768', INI.replace("800", "1024").replace("600", "768").replace("Old", "Photos")],
  ])("are two steps: %s", (goal, after) => {
    expect(goalOnFile(goal, "app.ini", INI)).toBe(after);
  });

  it("are one text when they are in quotes, and are written out when a step can't do them", () => {
    expect(goalOnFile('Set title to "width to 1024 and height to 768" in app.ini', "app.ini", INI)).toBe(INI.replace("Old", "width to 1024 and height to 768"));
    expect(goalOnFile("Replace width with w and height with h in app.ini", "app.ini", INI)).toMatch(/^REFUSED .*Replace width with w in app\.ini\. Replace height with h in app\.ini\./);
    expect(goalOnFile("Set width to 1024 and colour to red in app.ini", "app.ini", INI)).toMatch(/^REFUSED .*colour/);
  });
});

describe('"everywhere" at the end of a new text', () => {
  it("is asked about", () => {
    expect(goalOnFile("Replace Free delivery from 50 EUR with Free delivery everywhere in a.html", "a.html", "<p>Free delivery from 50 EUR</p>\n")).toMatch(/^REFUSED I can't tell whether "everywhere" belongs to the new text\./);
  });

  it("is the place behind one word, and text inside quotes", () => {
    expect(goalOnFile("Replace foo with bar everywhere in a.txt", "a.txt", "foo\nfoo\n")).toBe("bar\nbar\n");
    expect(goalOnFile('Replace "foo" with "free delivery everywhere" in a.txt', "a.txt", "foo\n")).toBe("free delivery everywhere\n");
  });
});

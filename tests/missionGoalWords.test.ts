import { describe, expect, it } from "vitest";
import { decomposeNaturalLanguageGoal } from "../src/core/goalMissionDecomposer.ts";
import { extractMentionedFiles, extractMissionConstraints } from "../src/core/missionConstraints.ts";
import { applySurgicalEditToText } from "../src/core/missionSurgicalEdits.ts";
import { goalOnFile, goalResult } from "./helpers/missionGoalText.ts";

const remarks = (goal: string): unknown => decomposeNaturalLanguageGoal({ goal }).nodes.find((n) => n.scopedInputs?.["remarks"])?.scopedInputs?.["remarks"];
const outcome = (goal: string): string => {
  const { nodes } = decomposeNaturalLanguageGoal({ goal });
  for (const { scopedInputs } of nodes) {
    const reason = (scopedInputs?.["editIntent"] as { reason?: string } | undefined)?.reason;
    if (reason) return `REFUSED ${reason}`;
    if (scopedInputs?.["phase"] === "needs_clearer_goal") return `REFUSED ${String(scopedInputs["reason"])}`;
  }
  return nodes.map((n) => String(n.scopedInputs?.["command"] ?? n.scopedInputs?.["phase"] ?? n.capability)).join(" ");
};

describe("two changes in one sentence", () => {
  const files = { "a.txt": "foo\nqux\nfoo\nqux\n", "b.txt": "foo\nqux\n" };

  it.each([
    "Replace foo with bar and qux with quux in a.txt",
    "Replace foo with bar in a.txt and qux with quux in b.txt",
    "On line 2 of a.txt replace foo with bar and on line 4 replace foo with baz",
    "Replace foo with bar on line 1 and foo with baz on line 3 of a.txt",
    "Replace foo with bar on line 1 of a.txt and with baz on line 3",
    "Change line 2 of a.txt to foo on line 3",
  ])("changes nothing and asks for one step each: %s", (goal) => {
    expect(goalResult(goal, files)).toMatch(/^REFUSED .*more than one change/);
  });

  it("does both when they are two steps, and one change in two files", () => {
    expect(goalResult("Replace foo with bar in a.txt and replace qux with quux in b.txt", files)).toEqual({ "a.txt": "bar\nqux\nbar\nqux\n", "b.txt": "foo\nquux\n" });
    expect(goalResult("Replace foo with bar in a.txt and b.txt", files)).toEqual({ "a.txt": "bar\nqux\nbar\nqux\n", "b.txt": "bar\nqux\n" });
  });

  it.each([
    ["Replace foo with \"salt and pepper\" in c.txt", "foo\n", "salt and pepper\n"],
    ['Replace foo with "bar and qux with quux" in c.txt', "foo\n", "bar and qux with quux\n"],
    ['Replace "salt and pepper" with sugar in c.txt', "salt and pepper\n", "sugar\n"],
    ["Set title to Rock and Roll in c.ini", "title = x\n", "title = Rock and Roll\n"],
  ])("keeps an 'and' that belongs to the text: %s", (goal, before, after) => {
    expect(goalOnFile(goal, goal.includes("c.ini") ? "c.ini" : "c.txt", before)).toBe(after);
  });
});

describe("two texts or files in one sentence", () => {
  it.each(['Write "x" to c.txt and "y" to d.txt', 'Write "x" to c.txt and then "y" to d.txt', 'Append "x" to c.txt and "y" to d.txt'])("writes nothing when they belong to different files: %s", (goal) => {
    expect(goalResult(goal, {})).toMatch(/^REFUSED \S/);
  });

  it.each([
    ['Create c.txt with "one" and "two"', "one\ntwo"],
    ['Create c.txt with the lines "one", "two" and "three"', "one\ntwo\nthree"],
    ['Write "one and two" to c.txt', "one and two"],
  ])("writes every text it was given: %s", (goal, text) => {
    expect(goalResult(goal, {})).toEqual({ "c.txt": text });
  });

  it("adds what is quoted, never the words that describe a line of another file", () => {
    expect(goalOnFile('Append "gamma" and "delta" to c.txt', "c.txt", "beta\n")).toBe("beta\ngamma\ndelta\n");
    expect(goalOnFile("Append the last error from server.log to c.txt", "c.txt", "beta\n")).toMatch(/^REFUSED .*server\.log/);
    expect(goalOnFile('Append "the last error from server.log" to c.txt', "c.txt", "beta\n")).toBe("beta\nthe last error from server.log\n");
  });
});

describe("the names of files", () => {
  it.each(["büro.txt", "über.txt", "日本.txt", "заметки.txt", "docs/résumé.md"])("may have letters of any language: %s", (name) => {
    expect(extractMentionedFiles(`Read ${name} please`)).toEqual([name]);
    expect(goalOnFile(`Replace foo with bar in ${name}`, name, "foo\n")).toBe("bar\n");
    expect(goalResult(`Write "x" to ${name}`, {})).toEqual({ [name]: "x" });
    expect(extractMissionConstraints(`Don't touch ${name}`).forbiddenWritePaths).toEqual([name]);
  });

  it("may have spaces inside quotes, and backslashes between folders", () => {
    expect(goalOnFile('Replace foo with bar in "my notes.txt"', "my notes.txt", "foo\n")).toBe("bar\n");
    expect(goalOnFile("Replace foo with bar in config\\app.ini", "config/app.ini", "a = foo\n")).toBe("a = bar\n");
    expect(goalResult('Replace foo with bar in "my notes.txt". Don\'t touch "my notes.txt".', { "my notes.txt": "foo\n" })).toMatch(/^REFUSED .*forbids/);
    expect(goalOnFile('Replace "foo" with "see my notes.txt" in a.txt', "a.txt", "foo\n")).toBe("see my notes.txt\n");
  });

  it.each([
    ["Replace foo with bar in data (1).txt", /in quotes, such as "data \(1\)\.txt"/],
    ["Replace foo with bar in *.txt", /one by one, not "\*\.txt"/],
  ])("are never cut to a part that also is a name: %s", (goal, reason) => {
    expect(goalResult(goal, { ".txt": "foo\n" })).toMatch(reason);
  });
});

describe("the text a change looks for", () => {
  it.each([
    ["http://a https://b", "http with https", "https://a https://b"],
    ["Ann Anna Annual", "Ann with Eva", "Eva Anna Annual"],
    ["80 180 80px", "80 with 90", "90 180 90px"],
    ["f\u00FCr f\u00FCrs", "f\u00FCr with for", "for f\u00FCrs"],
    ["port port_max", '"port" with "PORT"', "PORT port_max"],
  ])("is a word of its own where there is one: %s", (before, change, after) => {
    expect(goalOnFile(`Replace ${change} in a.txt`, "a.txt", `${before}\n`)).toBe(`${after}\n`);
  });

  it("may be the inside of longer words where it stands nowhere else, except in the new text itself", () => {
    expect(goalOnFile("Replace foo with bar in a.txt", "a.txt", "fooBar food\n")).toBe("barBar bard\n");
    expect(goalOnFile("Replace colour with colours in a.txt", "a.txt", "colours colourful\n")).toBe("colours coloursful\n");
  });

  it("is named on the card where it stays inside a longer word", () => {
    const edit = { op: "replace_text", relativePath: "a.txt", find: "foo", replace: "bar" } as const;
    expect(applySurgicalEditToText("foo\nfood\n", edit)).toMatchObject({ nextContent: "bar\nfood\n", notes: ['"foo" is also part of a longer word on line 2. That stays as it is.'] });
    expect(applySurgicalEditToText("foo\nfoo\n", edit)).toEqual({ ok: true, nextContent: "bar\nbar\n", changed: true });
  });

  it("may be the name of a value in code: that gets the value, or the question which of the two is meant", () => {
    const code = 'export const host = "localhost";\n';
    expect(goalOnFile("Change host to example.com in a.ts", "a.ts", code)).toBe('export const host = "example.com";\n');
    expect(goalOnFile("Change host to origin in a.ts", "a.ts", code)).toMatch(/^REFUSED .*new value, write: Set host.*change the name, write: Replace "host"/);
    expect(goalOnFile('Replace "host" with "origin" in a.ts', "a.ts", code)).toBe('export const origin = "localhost";\n');
    expect(goalOnFile("Change load to fetch in a.ts", "a.ts", "function load() {}\nload();\n")).toBe("function fetch() {}\nfetch();\n");
  });
});

describe("words around an edit that must not stop it", () => {
  it.each(["and save it", "and save the file", "and save the changes", "and let me know when it is done", "and tell me"])("are no step of their own: %s", (words) => {
    expect(goalOnFile(`Replace foo with bar in a.txt ${words}`, "a.txt", "foo\n")).toBe("bar\n");
    expect(remarks(`Replace foo with bar in a.txt ${words}`)).toBeUndefined();
  });

  it.each(["The file has 4 lines.", "It is a short file.", "notes.txt has the wrong thing on it."])("leave the edit as it is, and are named on its card: %s", (words) => {
    expect(goalOnFile(`Replace foo with bar in a.txt. ${words}`, "a.txt", "foo\n")).toBe("bar\n");
    expect(remarks(`Replace foo with bar in a.txt. ${words}`)).toHaveLength(1);
  });

  it.each(["and commit the change", "and book a flight", ". And run the tests.", ", first commit it", ", one of them", ", second one only", ", skip the second", ", and Tom with Tim", ". Wait, forget that.", ". Never mind.", ". The second one is fine."])("stop it, with a question, when they ask for something else: %s", (words) => {
    expect(goalOnFile(`Replace foo with bar in a.txt${words.startsWith(",") || words.startsWith(".") ? "" : " "}${words}`, "a.txt", "foo\nfoo\n")).toMatch(/^REFUSED \S/);
  });

  it.each([", first match only", ". First one only.", ", the first one", ", just once"])("may limit it to the first match: %s", (words) => {
    expect(goalOnFile(`Replace foo with bar in a.txt${words}`, "a.txt", "foo\nfoo\n")).toBe("bar\nfoo\n");
  });

  it.each([", all of them", ", everywhere", ", case sensitive", ". No typos please.", ". No need to test it.", ". Not a big deal.", " and make sure it works", " and make sure nothing else changes", ". Everything else stays.", " with no other changes"])("agree with what it does anyway: %s", (words) => {
    expect(goalOnFile(`Replace foo with bar in a.txt${words}`, "a.txt", "foo\nfoo\n")).toBe("bar\nbar\n");
    expect(remarks(`Replace foo with bar in a.txt${words}`)).toBeUndefined();
  });

  it.each([", keep the greeting", ", keeping it in one line", ". The word Tom has to stay.", ". Be careful with b.txt."])("are asked about when they limit how it is done: %s", (words) => {
    const { negativeConstraints } = decomposeNaturalLanguageGoal({ goal: `Replace foo with bar in a.txt${words}` });
    expect(negativeConstraints.unparsedNegativeClauses).toEqual([words.replace(/^[,.\s]+|\.$/g, "")]);
    expect(goalOnFile(`Replace foo with bar in a.txt${words}`, "a.txt", "foo\n")).toBe("bar\n");
  });

  it.each(["Edit a.txt and replace foo with bar", "Go to a.txt, find foo and replace it with bar", "Read a.txt, find foo and change it to bar", "Search a.txt for foo and replace it with bar", "Find foo and replace with bar in a.txt", "Quick one: replace foo with bar in a.txt", "Small change: replace foo with bar in a.txt", "Replace foo with bar in the letter a.txt"])("may lead up to it: %s", (goal) => {
    expect(goalOnFile(goal, "a.txt", "foo, food\n")).toBe("bar, food\n");
  });

  it.each(["Replace it with bar in a.txt", "Replace all with bar in a.txt", "a.txt says foo. Replace it with bar.", "Replace foo with bar in the first letter a.txt"])("must say which text and which file is meant: %s", (goal) => {
    expect(goalOnFile(goal, "a.txt", "foo it all\n")).toMatch(/^REFUSED \S/);
  });

  it.each(["as well as b.txt", ", same for b.txt", ", b.txt too", "and add a line at the end saying done", ". The last line should stay."])("stop it when they may change what it is about: %s", (words) => {
    expect(goalOnFile(`Replace foo with bar in a.txt ${words}`, "a.txt", "foo\n")).toMatch(/^REFUSED \S/);
  });

  it("may say where a line is added when that is the end", () => {
    expect(goalOnFile('Append "x" to a.txt on a new line', "a.txt", "foo\n")).toBe("foo\nx\n");
    expect(goalOnFile('Insert "x" as a new line after line 1 in a.txt', "a.txt", "foo\n")).toMatch(/^REFUSED .*not in between/);
  });

  it("still save what was found into the file that is named", () => {
    const { nodes } = decomposeNaturalLanguageGoal({ goal: "Extract version from package.json and save it to report.md" });
    expect(nodes.filter((n) => n.capability === "CodeAct").flatMap((n) => n.scopedInputs?.["edits"] ?? [])).toEqual([expect.objectContaining({ op: "extract_report", relativePath: "report.md", sourcePath: "package.json" })]);
  });
});

describe("goals a mission has no result for", () => {
  it.each([
    "What is the version in package.json?",
    "Summarize README.md",
    "List the files",
    "Count the lines in a.txt and tell me",
    "Check types",
    "Run the tests",
    "Read README.md and improve it",
    "Check app.js for bugs and fix them",
    "Check README.md for typos and correct them",
    "Find all TODO comments and list them in todo.md",
    "Read notes.txt and translate it to German in notes-de.txt",
    "Run npm test and save the output to report.md",
    "Run npm test and write the results to test-results.txt",
  ])("are refused with what to write instead: %s", (goal) => {
    expect(outcome(goal)).toMatch(/^REFUSED .*(?:For example|for example|the mission itself shows)/i);
  });

  it.each([
    ["Read notes.txt", "scope_audit"],
    ["Search for TODO in the project", "scope_audit"],
    ["Inspect materials.py; never run anything", "scope_audit"],
    ["Run npm test", "npm test"],
    ["Run npm run build", "npm run build"],
  ])("but looking and running are done when that is all: %s", (goal, does) => {
    expect(outcome(goal)).toContain(does);
    expect(outcome(goal)).not.toMatch(/REFUSED/);
  });

  it.each([
    "Summarize a.txt in b.md",
    "Summarize a.txt and save it to b.md",
    "Read a.txt and summarize its contents in b.md",
    "Never delete a.txt; summarize it in b.md",
    "Read a.txt. Write a summary of it to b.md",
  ])("but an answer that has a file to go to is a report: %s", (goal) => {
    const { nodes } = decomposeNaturalLanguageGoal({ goal });
    expect(nodes.filter((n) => n.capability === "CodeAct").flatMap((n) => n.scopedInputs?.["edits"] ?? [])).toEqual([expect.objectContaining({ op: "extract_report", relativePath: "b.md", sourcePath: "a.txt" })]);
  });

  const refusals = (goal: string): string[] =>
    decomposeNaturalLanguageGoal({ goal }).nodes.flatMap((n) => (n.scopedInputs?.["editIntent"] as { reason?: string } | undefined)?.reason ?? []);

  it("reads no file that the goal says not to read, however the report is asked for", () => {
    for (const goal of [
      "Don't read a.txt. Write a summary of it to b.md",
      "Don't read a.txt. Write a summary of a.txt to b.md",
      "Never open a.txt; summarize it in b.md",
      "Don't change or read a.txt. Create b.md with port from a.txt",
      "Don't read a.txt but write a summary of a.txt to b.md",
      "Don't read any files. Write a summary of a.txt to b.md",
      "Avoid reading .txt files. Write a summary of a.txt to b.md",
      "Don't read anything except c.txt. Write a summary of a.txt to b.md",
      "Read a.txt and c.txt. Don't open a.txt.",
    ]) {
      expect(refusals(goal), goal).toEqual([expect.stringMatching(/^Your goal says ".*", and I would have to read "a\.txt"/)]);
    }
    expect(refusals("Write a summary of private/a.txt to b.md. Never look inside the private folder.")).toEqual([expect.stringContaining('"private/a.txt"')]);
  });

  it.each([
    "Don't read c.txt. Write a summary of a.txt to b.md",
    "Without reading c.txt, write a summary of a.txt to b.md",
    "Don't read anything except a.txt. Write a summary of a.txt to b.md",
    "Don't read any file but a.txt; write a summary of a.txt to b.md",
    "Don't read any other files. Write a summary of a.txt to b.md",
    "Don't just read a.txt; write a summary of it to b.md",
    "Don't open b.md. Write a summary of a.txt to b.md",
    "Avoid reading .env files. Write a summary of a.txt to b.md",
    "Don't touch a.txt. Write a summary of it to b.md",
    "Read a.txt. Never touch c.txt. Write a summary of it to b.md",
  ])("still reads the file that may be read: %s", (goal) => {
    expect(refusals(goal)).toEqual([]);
    const { nodes } = decomposeNaturalLanguageGoal({ goal });
    expect(nodes.filter((n) => n.capability === "CodeAct").flatMap((n) => n.scopedInputs?.["edits"] ?? [])).toEqual([expect.objectContaining({ relativePath: "b.md", sourcePath: "a.txt" })]);
  });

  it("does not take a source for the file to write to", () => {
    expect(goalResult("Summarize the errors in build.log", { "build.log": "error: x\n" })).toMatch(/^REFUSED .*Write a summary of build\.log/);
    expect(goalOnFile('Write "a summary of it" to a.txt', "a.txt", "")).toBe("a summary of it");
  });

  it.each([
    ["Check a.txt and replace foo with bar in a.txt", "foo\n", "bar\n"],
    ["Open a.txt and replace foo with bar", "foo\n", "bar\n"],
    ["Look at a.txt and replace foo with bar", "foo\n", "bar\n"],
  ])("and looking before a change is part of it: %s", (goal, before, after) => {
    expect(goalOnFile(goal, "a.txt", before)).toBe(after);
    expect(remarks(goal)).toBeUndefined();
  });

  it("does not take the name of a file for a command to run", () => {
    const { nodes } = decomposeNaturalLanguageGoal({ goal: 'Write "ok" to test-results.txt' });
    expect(nodes.some((n) => n.scopedInputs?.["command"] !== undefined)).toBe(false);
  });
});

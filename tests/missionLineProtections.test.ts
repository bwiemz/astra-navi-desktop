import { describe, expect, it } from "vitest";
import { decomposeNaturalLanguageGoal } from "../src/core/goalMissionDecomposer.ts";
import { extractMissionConstraints } from "../src/core/missionConstraints.ts";
import { takeLineProtections } from "../src/core/missionLineProtections.ts";
import { goalOnFile, goalResult } from "./helpers/missionGoalText.ts";

const five = "foo\nfoo\nfoo\nfoo\nfoo\n";
const on = (...lines: number[]): string => [1, 2, 3, 4, 5].map((n) => (lines.includes(n) ? "bar\n" : "foo\n")).join("");

describe("a rule that names a line and something else", () => {
  const files = { "demo.txt": five, "docs/x.md": five, "b.txt": five };

  it.each([
    "Don't touch line 3 and the docs folder.",
    "Don't touch the docs folder and line 3.",
    "Never change line 3 and the docs folder.",
    "Leave line 3 and the docs folder alone.",
    "Don't touch line 3, nor the docs folder.",
  ])("keeps both: %s", (rule) => {
    expect(goalResult(`Replace foo with bar in demo.txt and docs/x.md. ${rule}`, files)).toEqual({ ...files, "demo.txt": on(1, 2, 4, 5) });
  });

  it.each(["Do not modify line 3 of demo.txt or b.txt.", "Do not modify line 3 of demo.txt or any other file.", "Don't touch line 3, nor b.txt."])("keeps a whole file it names: %s", (rule) => {
    expect(goalResult(`Replace foo with bar in demo.txt and b.txt. ${rule}`, files)).toEqual({ ...files, "demo.txt": on(1, 2, 4, 5) });
  });

  it("says which part is not done, and still does the rest", () => {
    const { nodes } = decomposeNaturalLanguageGoal({ goal: "Replace foo with bar in demo.txt and docs/x.md. Don't touch line 3 and the docs folder." });
    expect(nodes.find((n) => n.scopedInputs?.["forbidden"])?.scopedInputs?.["forbidden"]).toEqual(["change docs/x.md"]);
  });

  it("protects only the file it names, and every file when it names none", () => {
    expect(goalResult("Replace foo with bar in demo.txt and b.txt. Don't touch line 3 of demo.txt.", files)).toEqual({ ...files, "demo.txt": on(1, 2, 4, 5), "b.txt": on(1, 2, 3, 4, 5) });
    expect(goalResult("Replace foo with bar in demo.txt and b.txt. Don't touch line 3.", files)).toEqual({ ...files, "demo.txt": on(1, 2, 4, 5), "b.txt": on(1, 2, 4, 5) });
  });

  it("leaves the rest of the goal for the other rules", () => {
    const { protections, rest } = takeLineProtections("Replace foo with bar in demo.txt. Don't touch line 3 and the docs folder.");
    expect(protections.map((p) => p.spans)).toEqual([[[3, 3]]]);
    expect(extractMissionConstraints(rest).forbiddenWritePaths).toEqual(["docs"]);
    expect(takeLineProtections("Replace foo with bar on line 3 of demo.txt")).toEqual({ protections: [], rest: "Replace foo with bar on line 3 of demo.txt" });
  });

  it("does not read quoted text as a rule", () => {
    expect(goalOnFile('Replace foo with "do not touch line 3" in demo.txt', "demo.txt", "foo\n")).toBe("do not touch line 3\n");
  });
});

describe("everything except some lines", () => {
  it.each([
    "and leave everything except line 3 alone",
    ". Leave all lines except line 3 alone.",
    ". Leave everything but line 3 alone.",
    ", no other line than line 3",
    ". Don't change anything except line 3.",
    ". Nothing except line 3 should change.",
    ". Change nothing but line 3.",
    " without changing anything other than line 3",
    ". Do not edit any line besides line 3.",
  ])("changes only those: Replace foo with bar in demo.txt%s", (rule) => {
    expect(goalOnFile(`Replace foo with bar in demo.txt${rule.startsWith("and") ? " " : ""}${rule}`, "demo.txt", five)).toBe(on(3));
  });

  it.each([" except line 3", ". Leave line 3 alone.", ", all lines except line 3", ". Change everything except line 3.", ". Edit every line but line 3."])("and the other way round: Replace foo with bar in demo.txt%s", (rule) => {
    expect(goalOnFile(`Replace foo with bar in demo.txt${rule}`, "demo.txt", five)).toBe(on(1, 2, 4, 5));
  });

  it.each(["on all lines except line 3 of demo.txt", "everywhere except line 3 of demo.txt", "except on line 3 of demo.txt", "on every line but line 3 of demo.txt", "in demo.txt except line 3 of demo.txt"])(
    "takes the file from there when it is named nowhere else: Replace foo with bar %s",
    (place) => {
      expect(goalOnFile(`Replace foo with bar ${place}`, "demo.txt", five)).toBe(on(1, 2, 4, 5));
    },
  );

  it("does not add a line at the end then, but does when only one line is protected", () => {
    expect(goalOnFile('Append "x" to demo.txt. Don\'t change anything except line 3.', "demo.txt", five)).toMatch(/^REFUSED .*new line at the end is another line/);
    expect(goalOnFile('Append "x" to demo.txt. Leave line 3 alone.', "demo.txt", five)).toBe(`${five}x\n`);
  });
});

describe("a place that is read, or refused, but never dropped", () => {
  it.each([
    [" (line 3)", on(3)],
    [" (lines 2-3)", on(2, 3)],
    [", line 3", on(3)],
    [", line 3 only", on(3)],
    [" but only on lines 2 and 3", on(2, 3)],
    [" (but not line 3)", on(1, 2, 4, 5)],
    [" - not on line 3", on(1, 2, 4, 5)],
    [", line 3 stays", on(1, 2, 4, 5)],
  ])("Replace foo with bar in demo.txt%s", (place, after) => {
    expect(goalOnFile(`Replace foo with bar in demo.txt${place}`, "demo.txt", five)).toBe(after);
  });

  it.each([
    ["on ln 2 of demo.txt", on(2)],
    ["on L3 of demo.txt", on(3)],
    ["only on line 2 of demo.txt", on(2)],
    ["just on line 2 of demo.txt", on(2)],
    ["only in demo.txt", five.replaceAll("foo", "bar")],
  ])("Replace foo with bar %s", (place, after) => {
    expect(goalOnFile(`Replace foo with bar ${place}`, "demo.txt", five)).toBe(after);
  });

  it("leaves no crumbs of a rule on the card", () => {
    for (const rule of ["(but not line 3)", "- not on line 3", "but only on lines 2 and 3"]) {
      const { nodes } = decomposeNaturalLanguageGoal({ goal: `Replace foo with bar in demo.txt ${rule}` });
      expect(nodes.some((n) => n.scopedInputs?.["leftOut"] !== undefined), rule).toBe(false);
    }
  });

  it.each(["in demo.txt except for the last line", "on row 3 of demo.txt", "in demo.txt. Don't touch the last line.", "in demo.txt, the last line", "in demo.txt. Leave line 3 alone, docs folder too.", "in demo.txt. Line 3 is off limits."])(
    "refuses: Replace foo with bar %s",
    (place) => {
      expect(goalOnFile(`Replace foo with bar ${place}`, "demo.txt", five)).toMatch(/^REFUSED \S/);
    },
  );

  it("keeps such words when they are the text", () => {
    expect(goalOnFile('Replace foo with "bar on row 3" in demo.txt', "demo.txt", "foo\n")).toBe("bar on row 3\n");
    expect(goalOnFile('Replace foo with "bar only" on line 2 of demo.txt', "demo.txt", "foo\nfoo\n")).toBe("foo\nbar only\n");
    expect(goalOnFile("Replace foo with bar in demo.txt. Leave the other lines alone.", "demo.txt", "foo\nx\n")).toBe("bar\nx\n");
  });
});

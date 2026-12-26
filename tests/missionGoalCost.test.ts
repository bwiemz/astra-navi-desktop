import { describe, expect, it } from "vitest";
import { decomposeNaturalLanguageGoal } from "../src/core/goalMissionDecomposer.ts";
import { applySurgicalEditToText } from "../src/core/missionSurgicalEdits.ts";
import { fastestCpuMs } from "./helpers/fastestRun.ts";

/** The longest goal a mission takes. */
const LONGEST = 2_000;
/** Reading one may take 50 ms of CPU on the machine it was tuned on; three times that leaves room for a slow one. */
const BUDGET_MS = 150;

/** Goals that say one thing over and over: what a reader that looks back or ahead is slowest at. */
const REPEATED: readonly (readonly [what: string, start: string, again: string, end: string])[] = [
  ["blanks in a step", "Replace foo with bar", " ", "in a.txt"],
  ["tabs in a step", "Replace foo with bar", "\t", "in a.txt"],
  ["empty lines in a step", "Replace foo with bar", "\n", "in a.txt"],
  ["line references", "Replace foo with bar on ", "line 1, ", "of a.txt"],
  ["excluded lines", "Replace foo with bar in a.txt except ", "line 1 and ", "line 2"],
  ["files", "Replace foo with bar in ", "a.txt, ", "b.txt"],
  ["files that stay as they are", "Leave ", "a.ts, ", "untouched"],
  ["bans", "", "Do not edit a.ts. ", ""],
  ["limits", "", "Only change a.ts, ", ""],
  ["circumstances", "", "On cancel, nothing should be written, ", ""],
  ["folders in a name", "Replace foo with bar in ", "a/", "b.txt"],
  ["dots in a name", "Replace foo with bar in ", "a.", "txt"],
  ["quotes", "Replace ", '"', " in a.txt"],
  ["arguments of a command", "Run node a.mjs ", '"x" ', ""],
  ["brackets that never close", "", "Fix (do not touch a.ts ", ""],
  ["changes in one step", "", "Change a from b to ", "c in a.txt"],
  ["arrows", "", "Change a -> b ", "in a.txt"],
  ["commands", "", "Run npm test and npm run lint and ", ""],
  ["words that lead to taking it back", "", "wait ", "x"],
  ["clauses of one word", "", "ab, ", ""],
  ["steps without a verb", "Leave ", "1. a\n", " alone"],
  ["low quotes", "", "\u201Ea\u201C ", ""],
  ["quotes that never close", "Replace foo with ", "\u201C ", ""],
  ["quotes with a sign right behind them", "", "`z`=> ", ""],
  ["labels", "", "this : ", "in a.txt"],
  ["a list of things to write", "Write the ", "ab, ", " from a.json to b.md"],
  ["a list of things to extract", "Extract ", "ab, ", " from a.json into b.md"],
  ["one long word", "", "a", ""],
  ["a long word that is not to change", "I don't want ", "a", " to change"],
  ["a long word to ask about", "Ask me about ", "a-", ""],
  ["a long word that stays", "", "a_", " stays as it was"],
  ["rules about lines that say nothing", "Set port to ", "lines 1-3 do not =>", " in a.txt"],
];

describe("the cost of reading a goal", () => {
  it.each(REPEATED)("stays small with nothing but %s", (_what, start, again, end) => {
    const goal = start + again.repeat(Math.floor((LONGEST - start.length - end.length) / again.length)) + end;
    expect(goal.length).toBeGreaterThan(LONGEST - 60);
    expect(fastestCpuMs(() => decomposeNaturalLanguageGoal({ goal }), BUDGET_MS)).toBeLessThan(BUDGET_MS);
  });

  it("grows with the file and not faster where a text stands in it many thousand times", () => {
    const change = (text: string) => () => applySurgicalEditToText(text, { op: "replace_text", relativePath: "a.txt", find: "ab", replace: "xy" });
    const small = fastestCpuMs(change("ab abc\n".repeat(4_000)), 1);
    expect(fastestCpuMs(change("ab abc\n".repeat(40_000)), 1)).toBeLessThan(40 * Math.max(small, 5));
  });
});

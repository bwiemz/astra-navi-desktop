import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkCommandAgainstConstraints,
  checkFileMutationAgainstConstraints,
  checkNetworkAgainstConstraints,
  decomposeNaturalLanguageGoal,
  extractMissionConstraints,
  rulesOpenForCommand,
} from "../src/core/goalMissionDecomposer.ts";
import { type FileText, openMissionFiles, planEdits, readEditSpecs } from "../src/core/missionEditPlan.ts";
import { createDisposableWorkspaceRoot } from "./helpers/disposableMissionWorkspace.ts";
import { EVERYDAY_FILES, EVERYDAY_GOALS, type Outcome } from "./helpers/everydayMissionGoals.ts";
import { EVERYDAY_RULES, type Verdict } from "./helpers/everydayMissionRules.ts";

/** The files as they are before each goal; what a goal changes is only worked out, not written. */
const workspace = createDisposableWorkspaceRoot("astra-everyday-");
for (const [name, text] of Object.entries(EVERYDAY_FILES)) {
  mkdirSync(dirname(join(workspace, name)), { recursive: true });
  writeFileSync(join(workspace, name), text);
}
const disk = openMissionFiles({ root: workspace, resolvePath: (path) => path });
afterAll(() => rmSync(workspace, { recursive: true, force: true }));

type Result = { readonly refused: string } | { readonly files: Record<string, string>; readonly runs: readonly string[] };

/** What a mission makes of a goal, in the terms of the table. The edits are planned as for the card and by the worker. */
function outcomeOf(goal: string): Result {
  const files: Record<string, string> = {};
  const runs: string[] = [];
  const now = (path: string, fresh: FileText): FileText => (files[path] === undefined ? fresh : { ok: true, text: files[path] });
  for (const { capability, scopedInputs: inputs = {} } of decomposeNaturalLanguageGoal({ goal, workspaceRoots: [workspace] }).nodes) {
    const reason = (inputs["editIntent"] as { reason?: string } | undefined)?.reason ?? inputs["reason"];
    if (typeof reason === "string") return { refused: reason };
    if (typeof inputs["command"] === "string") runs.push(inputs["command"]);
    if (capability !== "CodeAct") continue;
    const specs = readEditSpecs(inputs["edits"]);
    const plan = specs.ok ? planEdits(specs.edits, { identify: disk.identify, readTarget: (path) => now(path, disk.readTarget(path)), readSource: (path) => now(path, disk.readSource(path)) }) : specs;
    if (!plan.ok) return { refused: plan.error };
    for (const change of plan.changes) files[change.relativePath] = change.afterText;
  }
  return { files, runs };
}

function wanted({ files = {}, runs = [] }: Outcome): Result {
  const before: Readonly<Record<string, string>> = EVERYDAY_FILES;
  return { files: Object.fromEntries(Object.entries(files).map(([name, change]) => [name, change?.(before[name] ?? "") ?? ""])), runs };
}

/** What a rule does to an act, before anybody is asked for the usual approval. */
function verdictOf(goal: string, act: string): Verdict {
  const rules = extractMissionConstraints(goal);
  const [kind = ""] = act.split(" ");
  const what = act.slice(kind.length + 1);
  const command = kind === "write" || kind === "fetch" ? undefined : kind === "rm" ? act : what;
  const check =
    command !== undefined
      ? checkCommandAgainstConstraints(command, rules, "/work")
      : kind === "write"
        ? checkFileMutationAgainstConstraints(what, "write", rules, "/work")
        : checkNetworkAgainstConstraints("https://example.com", rules);
  if (!check.allowed) return "refused";
  return rules.unparsedNegativeClauses.length > 0 || (command !== undefined && rulesOpenForCommand(command, rules).length > 0) ? "asked" : "free";
}

describe("everyday goals do what they say, or nothing", () => {
  for (const [group, rows] of Object.entries(EVERYDAY_GOALS)) {
    it.each(rows)(`${group}: %s`, (goal, outcome) => {
      const got = outcomeOf(goal);
      if (outcome.refused) expect("refused" in got ? got.refused : JSON.stringify(got)).toMatch(outcome.refused);
      else expect(got).toEqual(wanted(outcome));
    });
  }

  it("covers at least 200 different goals", () => {
    const goals = Object.values(EVERYDAY_GOALS).flatMap((rows) => rows.map(([goal]) => goal));
    expect(new Set(goals).size).toBe(goals.length);
    expect(goals.length).toBeGreaterThanOrEqual(200);
  });
});

describe("everyday rules are held, asked about, or no rules", () => {
  for (const [group, rows] of Object.entries(EVERYDAY_RULES)) {
    it.each(rows)(`${group}: %s`, (goal, expected) => {
      expect(Object.fromEntries(Object.keys(expected).map((act) => [act, verdictOf(goal, act)]))).toEqual(expected);
    });
  }
});

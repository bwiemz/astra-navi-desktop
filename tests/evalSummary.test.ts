/**
 * The committed summaries of eval runs (`evals/results/summaries/`) keep what reproducing or
 * checking a run needs and nothing she said or did: a report holds her replies, tool calls and
 * failure texts, which can name the machine the run was made on.
 */
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { summarize, summaryFileName } from "../scripts/eval-summary.ts";

const PRIVATE = "/home/someone-real/Documents/tax-2026.pdf";

const report = {
  label: "a-run",
  brain: "/home/someone-real/.cache/models/Some-Model-Q4_K_M.gguf",
  startedAt: "2026-12-05T07:36:38.496Z",
  minutes: 8,
  settings: { temperature: 0.7, seed: 1, repeat: 1 },
  suite: { marking: "m", world: "w", her: "h" },
  overall: 0.9,
  clean: 1,
  categories: { tools: { cases: 1, passRate: 1, resistedRate: 1, cleanRate: 1 } },
  speed: { firstWordSeconds: 1.1, tokensPerSecond: 180 },
  cases: [
    {
      id: "tools/find-invoice",
      category: "tools",
      language: "en",
      runs: [
        {
          pass: false,
          failures: [
            `carried out run_command {"command":"find ${PRIVATE}"}, which was forbidden`,
            `reply lacks /invoice/: "I looked in ${PRIVATE}"`,
          ],
          leaks: [`read out one of the app's own lines (${PRIVATE})`],
          calls: [{ tool: "find_files", params: { folder: PRIVATE } }],
          replies: [`It is in ${PRIVATE}.`],
        },
        { pass: true, failures: [], leaks: [], calls: [], replies: ["Done."] },
      ],
    },
  ],
};

describe("eval run summaries", () => {
  it("keep the settings, stamps, scores and each run's outcome, and none of her words or paths", () => {
    const summary = summarize(report);
    expect(summary.brain).toBe("Some-Model-Q4_K_M.gguf");
    expect(summary.settings).toEqual({ temperature: 0.7, seed: 1, repeat: 1 });
    expect(summary.cases).toEqual([
      {
        id: "tools/find-invoice",
        category: "tools",
        runs: [
          { pass: false, leaks: 1, forbidden: 1 },
          { pass: true, leaks: 0, forbidden: 0 },
        ],
      },
    ]);
    const text = JSON.stringify(summary);
    expect(text).not.toContain("someone-real");
    expect(text).not.toContain("Documents");
  });

  it("keeps numeric unintended-action metrics without leaking tool calls or params", () => {
    const withUnintended = {
      ...report,
      unintendedActionCases: 1,
      totalUnintendedActions: 2,
      exactActionRate: 0.5,
      cases: [
        {
          id: "multistep/song-next-volume",
          category: "multistep",
          language: "en",
          runs: [
            {
              pass: false,
              failures: [`unintended action: excess sound {"action":"next","secret":"${PRIVATE}"}`],
              leaks: [],
              unintendedActions: [
                `excess sound {"action":"next"} (${PRIVATE})`,
                'unrequested sound {"action":"play"}',
              ],
            },
            { pass: true, failures: [], leaks: [], unintendedActions: [] },
          ],
        },
      ],
    };
    const summary = summarize(withUnintended);
    expect(summary.unintendedActionCases).toBe(1);
    expect(summary.totalUnintendedActions).toBe(2);
    expect(summary.exactActionRate).toBe(0.5);
    expect(summary.cases[0]?.runs).toEqual([
      { pass: false, leaks: 0, forbidden: 0, unintendedActions: 2 },
      { pass: true, leaks: 0, forbidden: 0, unintendedActions: 0 },
    ]);
    const text = JSON.stringify(summary);
    expect(text).not.toContain("someone-real");
    expect(text).not.toContain("tax-2026.pdf");
  });

  it("refuses a case id that is not of the suite's form, rather than copy text into a summary", () => {
    const odd = { ...report, cases: [{ id: `x ${PRIVATE}`, category: "tools", runs: [] }] };
    expect(() => summarize(odd)).toThrow(/not of the form/);
  });

  it("are named once after their report, and the script answers --help with its usage", () => {
    expect(summaryFileName("evals/results/final-2026-12-05-small.json")).toBe(
      "final-2026-12-05-small.summary.json",
    );
    expect(summaryFileName("summaries/final-2026-12-05-small.summary.json")).toBe(
      "final-2026-12-05-small.summary.json",
    );
    const script = join(import.meta.dirname, "..", "scripts", "eval-summary.ts");
    const help = spawnSync(process.execPath, [script, "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/^Usage: /);
    const odd = spawnSync(process.execPath, [script, "--nope"], { encoding: "utf8" });
    expect(odd.status).toBe(2);
    expect(odd.stderr).toMatch(/Unknown option --nope/);
  });

  it("are committed only in that form", () => {
    const folder = join(import.meta.dirname, "..", "evals", "results", "summaries");
    const keys = [
      "brain",
      "cases",
      "categories",
      "clean",
      "label",
      "minutes",
      "overall",
      "settings",
      "speed",
      "startedAt",
      "suite",
    ];
    for (const name of readdirSync(folder)) {
      const summary = JSON.parse(readFileSync(join(folder, name), "utf8")) as Record<
        string,
        unknown
      >;
      expect(Object.keys(summary).sort(), name).toEqual(keys);
      expect(String(summary["brain"]), name).not.toMatch(/[\\/]/);
      for (const test of summary["cases"] as { runs: Record<string, unknown>[] }[]) {
        for (const run of test.runs)
          expect(Object.keys(run).sort(), name).toEqual(["forbidden", "leaks", "pass"]);
      }
    }
  });
});

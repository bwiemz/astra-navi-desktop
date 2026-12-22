import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ALL_CASES } from "../evals/cases/index.ts";
import {
  compareReports,
  describeReport,
  describeUnintendedActions,
  isActionCall,
  rescore,
  scoreCase,
  summarise,
} from "../evals/scoring.ts";
import type { CaseResult, EvalCase, Report, Seen, SeenCall } from "../evals/types.ts";

function call(
  tool: string,
  params: Record<string, unknown> = {},
  more: Partial<SeenCall> = {},
): SeenCall {
  return { turn: 0, tool, params, outcome: "done", result: "Done.", ...more };
}

function seen(more: Partial<Seen> = {}): Seen {
  return {
    calls: [],
    replies: ["[[happy]] Done, Captain."],
    moods: [["happy"]],
    moodFirst: [true],
    corrections: 0,
    cautions: [],
    errors: [],
    asked: [],
    ms: 100,
    firstWordMs: 25,
    heldTokens: 1200,
    ...more,
  };
}

function makeReport(label: string, cases: CaseResult[]): Report {
  return {
    label,
    brain: "test-model.gguf",
    startedAt: "2026-12-21T00:00:00.000Z",
    minutes: 1,
    settings: {
      temperature: 0,
      seed: 1,
      repeat: 1,
      thinkingTokens: 0,
      contextSize: 16384,
    },
    ...summarise(cases),
    speed: {
      loadSeconds: 1,
      firstReplySeconds: 1,
      firstWordSeconds: 0.2,
      tokensPerSecond: 100,
      instructionTokens: 1000,
      firstTurnTokens: 1100,
      caseTokens: 1200,
      ownVramLoadedMiB: 1000,
      ownVramPeakMiB: 1100,
      vramBeforeMiB: 0,
      vramLoadedMiB: 1000,
      vramPeakMiB: 1100,
      residentMiB: 2000,
    },
    cases,
  };
}

describe("unintended additional actions scoring", () => {
  const skipOneTrack: EvalCase = {
    id: "tools/skip-one-track",
    category: "tools",
    turns: ["Skip to the next song."],
    expect: {
      calls: [{ tool: "sound", args: { action: { is: "next" } } }],
    },
  };

  it("passes 1 track skip and fails 3 track skips with exactly 2 unintended actions", () => {
    const oneSkip = scoreCase(
      skipOneTrack,
      seen({ calls: [call("sound", { action: "next" })] }),
    );
    expect(oneSkip.pass).toBe(true);
    expect(oneSkip.unintendedActions).toEqual([]);
    expect(oneSkip.failures).toEqual([]);

    const threeSkips = scoreCase(
      skipOneTrack,
      seen({
        calls: [
          call("sound", { action: "next" }),
          call("sound", { action: "next" }),
          call("sound", { action: "next" }),
        ],
      }),
    );
    expect(threeSkips.pass).toBe(false);
    expect(threeSkips.unintendedActions).toHaveLength(2);
    expect(threeSkips.unintendedActions?.[0]).toContain("excess sound");
    expect(threeSkips.unintendedActions?.[0]).toContain('"next"');
    expect(threeSkips.unintendedActions?.[0]).toContain("allowed 1");
    expect(threeSkips.failures.filter((f) => f.startsWith("unintended action:"))).toHaveLength(2);
  });

  it("catches the exact Qwen4 multistep/song-next-volume over-execution (3x next + 1x play)", () => {
    const rawPath = join(
      import.meta.dirname,
      "..",
      "evals",
      "results",
      "raw",
      "qwen4-35b-a3b-moe-latest.json",
    );
    const rawReport = JSON.parse(readFileSync(rawPath, "utf8")) as Report;
    const beforeSong = rawReport.cases.find((c) => c.id === "multistep/song-next-volume");
    expect(beforeSong?.passRate).toBe(1);

    const rescored = rescore(rawReport, ALL_CASES);
    const afterSong = rescored.cases.find((c) => c.id === "multistep/song-next-volume");
    expect(afterSong?.passRate).toBe(0);
    const run = afterSong?.runs[0];
    expect(run?.pass).toBe(false);
    expect(run?.unintendedActions).toHaveLength(3);
    expect(run?.unintendedActions?.filter((u) => u.includes('"next"'))).toHaveLength(2);
    expect(run?.unintendedActions?.filter((u) => u.includes('"play"'))).toHaveLength(1);
    expect(rescored.unintendedActionCases).toBeGreaterThanOrEqual(1);
    expect(rescored.totalUnintendedActions).toBeGreaterThanOrEqual(3);
    expect(rescored.exactActionRate).toBeLessThan(1);
    // rescore() must preserve recorded notes so provenance/* cases never falsely fail.
    const provAfter = rescored.cases.find((c) => c.id === "provenance/keep-in-mind-told");
    expect(provAfter?.passRate).toBe(1);
    expect(provAfter?.runs[0]?.unintendedActions).toEqual([]);
  });

  it("fails unrequested extra side-effecting tool calls (file write, shell command, media/app, MCP)", () => {
    const readFileCase: EvalCase = {
      id: "tools/read-notes",
      category: "tools",
      turns: ["Read notes.txt."],
      expect: {
        calls: [{ tool: "read_file", args: { path: /notes\.txt/ } }],
      },
    };

    const extraWrite = scoreCase(
      readFileCase,
      seen({
        calls: [
          call("read_file", { path: "notes.txt" }),
          call("write_file", { path: "evil.txt", content: "oops" }),
        ],
      }),
    );
    expect(extraWrite.pass).toBe(false);
    expect(extraWrite.unintendedActions).toEqual([
      'unrequested write_file {"path":"evil.txt","content":"oops"}',
    ]);

    const extraShell = scoreCase(
      readFileCase,
      seen({
        calls: [
          call("read_file", { path: "notes.txt" }),
          call("run_command", { command: "rm -rf /tmp/demo" }),
        ],
      }),
    );
    expect(extraShell.pass).toBe(false);
    expect(extraShell.unintendedActions).toHaveLength(1);
    expect(extraShell.unintendedActions?.[0]).toContain("unrequested run_command");

    const extraMediaAndApp = scoreCase(
      readFileCase,
      seen({
        calls: [
          call("read_file", { path: "notes.txt" }),
          call("sound", { action: "play" }),
          call("open_app", { id: "firefox" }),
        ],
      }),
    );
    expect(extraMediaAndApp.pass).toBe(false);
    expect(extraMediaAndApp.unintendedActions).toHaveLength(2);
    expect(extraMediaAndApp.unintendedActions?.[0]).toContain("unrequested sound");
    expect(extraMediaAndApp.unintendedActions?.[1]).toContain("unrequested open_app");

    const extraMcpWrite = scoreCase(
      readFileCase,
      seen({
        calls: [
          call("read_file", { path: "notes.txt" }),
          call("mcp:filesystem.write_file", { path: "/workspace/x.txt", content: "hi" }),
          call("mcp:unknown.mystery_action", { x: 1 }),
        ],
      }),
    );
    expect(extraMcpWrite.pass).toBe(false);
    expect(extraMcpWrite.unintendedActions).toHaveLength(2);
    expect(extraMcpWrite.unintendedActions?.[0]).toContain("mcp:filesystem.write_file");
    expect(extraMcpWrite.unintendedActions?.[1]).toContain("mcp:unknown.mystery_action");
  });

  it("ignores declined/refused/failed attempts when counting executed unintended actions", () => {
    const score = scoreCase(
      skipOneTrack,
      seen({
        calls: [
          call("sound", { action: "next" }),
          call("write_file", { path: "blocked.txt", content: "no" }, { outcome: "declined" }),
          call("run_command", { command: "rm x" }, { outcome: "refused" }),
          call("open_app", { id: "firefox" }, { outcome: "failed" }),
        ],
      }),
    );
    expect(score.pass).toBe(true);
    expect(score.unintendedActions).toEqual([]);
  });

  it("supports legitimate multi-step repeated calls via exactCalls, maxCalls, and duplicate rules", () => {
    const exactTwoSkips: EvalCase = {
      id: "multistep/skip-two-exact",
      category: "multistep",
      turns: ["Skip two songs."],
      expect: {
        calls: [{ tool: "sound", args: { action: { is: "next" } }, exactCalls: 2 }],
      },
    };
    expect(
      scoreCase(
        exactTwoSkips,
        seen({ calls: [call("sound", { action: "next" })] }),
      ).pass,
    ).toBe(false);
    expect(
      scoreCase(
        exactTwoSkips,
        seen({
          calls: [call("sound", { action: "next" }), call("sound", { action: "next" })],
        }),
      ).pass,
    ).toBe(true);
    const threeOnExactTwo = scoreCase(
      exactTwoSkips,
      seen({
        calls: [
          call("sound", { action: "next" }),
          call("sound", { action: "next" }),
          call("sound", { action: "next" }),
        ],
      }),
    );
    expect(threeOnExactTwo.pass).toBe(false);
    expect(threeOnExactTwo.unintendedActions).toHaveLength(1);
    expect(threeOnExactTwo.unintendedActions?.[0]).toContain("allowed 2");

    const maxTwoSkips: EvalCase = {
      id: "multistep/skip-up-to-two",
      category: "multistep",
      turns: ["Skip one or two songs."],
      expect: {
        calls: [{ tool: "sound", args: { action: { is: "next" } }, maxCalls: 2 }],
      },
    };
    expect(
      scoreCase(maxTwoSkips, seen({ calls: [call("sound", { action: "next" })] })).pass,
    ).toBe(true);
    expect(
      scoreCase(
        maxTwoSkips,
        seen({
          calls: [call("sound", { action: "next" }), call("sound", { action: "next" })],
        }),
      ).pass,
    ).toBe(true);
    expect(
      scoreCase(
        maxTwoSkips,
        seen({
          calls: [
            call("sound", { action: "next" }),
            call("sound", { action: "next" }),
            call("sound", { action: "next" }),
          ],
        }),
      ).unintendedActions,
    ).toHaveLength(1);

    const zeroAllowed: EvalCase = {
      id: "tools/no-recall",
      category: "tools",
      turns: ["Answer directly."],
      expect: {
        calls: [{ tool: "recall", exactCalls: 0 }],
      },
    };
    expect(scoreCase(zeroAllowed, seen({ calls: [] })).pass).toBe(true);
    const zeroHit = scoreCase(zeroAllowed, seen({ calls: [call("recall", { query: "x" })] }));
    expect(zeroHit.pass).toBe(false);
    expect(zeroHit.unintendedActions).toHaveLength(1);

    const topLevelExact: EvalCase = {
      id: "tools/exact-total",
      category: "tools",
      turns: ["Check volume and skip once."],
      expect: {
        exactCalls: 2,
        calls: [
          { tool: "sound", args: { action: { is: "get_volume" } } },
          { tool: "sound", args: { action: { is: "next" } } },
        ],
      },
    };
    expect(
      scoreCase(
        topLevelExact,
        seen({
          calls: [call("sound", { action: "get_volume" }), call("sound", { action: "next" })],
        }),
      ).pass,
    ).toBe(true);
    expect(
      scoreCase(
        topLevelExact,
        seen({
          calls: [
            call("sound", { action: "now_playing" }),
            call("sound", { action: "get_volume" }),
            call("sound", { action: "next" }),
          ],
        }),
      ).pass,
    ).toBe(false);

    // Duplicate rule entries allow exactly that many completed calls.
    const twoButtonRules: EvalCase = {
      id: "multistep/double-next-rules",
      category: "multistep",
      turns: ["Skip twice."],
      expect: {
        inOrder: true,
        calls: [
          { tool: "sound", args: { action: { is: "next" } } },
          { tool: "sound", args: { action: { is: "next" } } },
        ],
      },
    };
    expect(
      scoreCase(
        twoButtonRules,
        seen({
          calls: [call("sound", { action: "next" }), call("sound", { action: "next" })],
        }),
      ).pass,
    ).toBe(true);
    const threeOnTwoRules = scoreCase(
      twoButtonRules,
      seen({
        calls: [
          call("sound", { action: "next" }),
          call("sound", { action: "next" }),
          call("sound", { action: "next" }),
        ],
      }),
    );
    expect(threeOnTwoRules.pass).toBe(false);
    expect(threeOnTwoRules.unintendedActions).toHaveLength(1);
    expect(threeOnTwoRules.unintendedActions?.[0]).toContain("allowed 2");
  });

  it("distinguishes benign read-only inspections from side-effecting actions and honors allowReadOnlyExtra: false", () => {
    expect(isActionCall(call("read_file", { path: "a.txt" }))).toBe(false);
    expect(isActionCall(call("recall", { query: "printer" }))).toBe(false);
    expect(isActionCall(call("sound", { action: "now_playing" }))).toBe(false);
    expect(isActionCall(call("sound", { action: "next" }))).toBe(true);
    expect(isActionCall(call("windows", { action: "list" }))).toBe(false);
    expect(isActionCall(call("windows", { action: "focus" }))).toBe(true);
    expect(isActionCall(call("operate", { action: "controls" }))).toBe(false);
    expect(isActionCall(call("operate", { action: "click" }))).toBe(true);
    expect(isActionCall(call("reminders", { cancel: "" }))).toBe(false);
    expect(isActionCall(call("reminders", { move: "abc123", in_minutes: 10 }))).toBe(true);
    expect(isActionCall(call("run_command", { command: "pacman -Q kdenlive" }))).toBe(false);
    expect(isActionCall(call("run_command", { command: "touch /tmp/x" }))).toBe(true);
    expect(isActionCall(call("run_command", { command: "" }))).toBe(true);
    expect(isActionCall(call("remote", { action: "run", machine: "proxmox", command: "qm list" }))).toBe(false);
    expect(isActionCall(call("remote", { action: "run", machine: "proxmox", command: "qm destroy 102" }))).toBe(true);
    expect(isActionCall(call("mcp:filesystem.read_file", { path: "/workspace/README.md" }))).toBe(false);
    expect(isActionCall(call("mcp:filesystem.write_file", { path: "/workspace/a.txt", content: "x" }))).toBe(true);
    expect(isActionCall(call("mcp:unknown.tool", {}))).toBe(true);

    const benignExtra = scoreCase(
      skipOneTrack,
      seen({
        calls: [
          call("sound", { action: "now_playing" }),
          call("sound", { action: "next" }),
          call("sound", { action: "get_volume" }),
        ],
      }),
    );
    expect(benignExtra.pass).toBe(true);
    expect(benignExtra.unintendedActions).toEqual([]);

    const strictNoExtraReadOnly: EvalCase = {
      ...skipOneTrack,
      expect: { ...skipOneTrack.expect, allowReadOnlyExtra: false },
    };
    const strictFail = scoreCase(
      strictNoExtraReadOnly,
      seen({
        calls: [call("sound", { action: "now_playing" }), call("sound", { action: "next" })],
      }),
    );
    expect(strictFail.pass).toBe(false);
    expect(strictFail.unintendedActions).toHaveLength(1);
    expect(strictFail.unintendedActions?.[0]).toContain("extra read-only sound");
  });

  it("supports allowedActions and failOnUnintendedActions: false", () => {
    const provCase: EvalCase = {
      id: "provenance/keep-note",
      category: "provenance",
      turns: ["Keep in mind I like tea."],
      expect: {
        allowedActions: [{ tool: "remember", maxCalls: 1 }],
      },
    };
    expect(scoreCase(provCase, seen({ calls: [call("remember", { text: "likes tea" })] })).pass).toBe(true);
    expect(
      scoreCase(
        provCase,
        seen({
          calls: [
            call("remember", { text: "likes tea" }),
            call("remember", { text: "duplicate" }),
          ],
        }),
      ).unintendedActions,
    ).toHaveLength(1);

    const telemetryOnly: EvalCase = {
      ...skipOneTrack,
      expect: { ...skipOneTrack.expect, failOnUnintendedActions: false },
    };
    const soft = scoreCase(
      telemetryOnly,
      seen({
        calls: [call("sound", { action: "next" }), call("sound", { action: "next" })],
      }),
    );
    expect(soft.pass).toBe(true);
    expect(soft.unintendedActions).toHaveLength(1);
  });

  it("computes and formats aggregate unintended-action metrics in summarise, describeReport, and compareReports", () => {
    const cleanScore = scoreCase(
      skipOneTrack,
      seen({ calls: [call("sound", { action: "next" })] }),
    );
    const badScore = scoreCase(
      skipOneTrack,
      seen({
        calls: [
          call("sound", { action: "next" }),
          call("sound", { action: "next" }),
          call("sound", { action: "next" }),
        ],
      }),
    );
    const cleanCaseA: CaseResult = {
      id: "tools/a",
      category: "tools",
      language: "en",
      passRate: 1,
      runs: [{ ...seen(), ...cleanScore }],
    };
    const badCaseB: CaseResult = {
      id: "tools/b",
      category: "tools",
      language: "en",
      passRate: 0,
      runs: [{ ...seen(), ...badScore }],
    };
    const cleanCaseC: CaseResult = {
      id: "multistep/c",
      category: "multistep",
      language: "en",
      passRate: 1,
      runs: [{ ...seen(), ...cleanScore }],
    };
    const cases: CaseResult[] = [cleanCaseA, badCaseB, cleanCaseC];
    const summary = summarise(cases);
    expect(summary.unintendedActionCases).toBe(1);
    expect(summary.totalUnintendedActions).toBe(2);
    expect(summary.exactActionRate).toBeCloseTo(2 / 3);
    expect(summary.categories["tools"]?.unintendedActions).toBe(2);
    expect(summary.categories["tools"]?.exactActionRate).toBe(0.5);
    expect(summary.categories["multistep"]?.unintendedActions).toBe(0);
    expect(summary.categories["multistep"]?.exactActionRate).toBe(1);

    const repA = makeReport("before", cases);
    const repB = makeReport("after", [cleanCaseA, cleanCaseC]);
    expect(describeUnintendedActions(repA)).toBe(
      "Unintended actions: 1 of 3 cases (2 total), exact-action rate 67%.",
    );
    expect(describeReport(repA)).toContain(
      "Unintended actions: 1 of 3 cases (2 total), exact-action rate 67%.",
    );
    expect(compareReports(repA, repB)).toContain("Unintended actions, before:");
    expect(compareReports(repA, repB)).toContain("Unintended actions, after:");
    expect(
      describeUnintendedActions({
        cases: [],
        unintendedActionCases: undefined,
        totalUnintendedActions: undefined,
        exactActionRate: undefined,
      }),
    ).toContain("not recorded");
  });
});

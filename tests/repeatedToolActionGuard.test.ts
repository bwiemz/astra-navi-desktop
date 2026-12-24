import { describe, expect, it } from "vitest";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import {
  buildToolActionDedupKey,
  extractRequestedRepeatCount,
  runSharedToolLoop,
  type SharedToolCall,
  type SharedToolExecutionRecord,
} from "../src/core/sharedToolLoop.ts";

function makeFunctions(handler: (params: Record<string, unknown>) => Promise<string> | string): ChatSessionModelFunctions {
  return {
    sound: {
      description: "Control playback and volume",
      params: {
        type: "object",
        properties: {
          action: { type: "string" },
          level: { type: "number" },
        },
        required: ["action"],
      },
      handler: handler as never,
    },
  } as unknown as ChatSessionModelFunctions;
}

describe("P1.2 pre-execution repeated tool action guard", () => {
  it("deduplicates playback sound actions strictly by action while keeping set_volume keyed by level", () => {
    expect(buildToolActionDedupKey("sound", { action: "next" })).toBe("sound:next");
    expect(buildToolActionDedupKey("sound", { action: "next", level: 40 })).toBe("sound:next");
    expect(buildToolActionDedupKey("sound", { action: "set_volume", level: 40 })).toBe(
      "sound:set_volume:40",
    );
    expect(buildToolActionDedupKey("sound", { action: "set_volume", level: 60 })).toBe(
      "sound:set_volume:60",
    );
    expect(extractRequestedRepeatCount("Skip to the next song", "sound", { action: "next" })).toBe(1);
    expect(extractRequestedRepeatCount("Skip 3 tracks", "sound", { action: "next" })).toBe(3);
    expect(extractRequestedRepeatCount("Skip two songs please", "sound", { action: "next" })).toBe(2);
    expect(extractRequestedRepeatCount("Do it twice", "sound", { action: "next" })).toBe(2);
  });

  it("executes sound(next) only once for a single-skip request even with extraneous level args", async () => {
    let calls = 0;
    const seenExecutions: SharedToolExecutionRecord[][] = [];
    const scriptedSteps: SharedToolCall[][] = [
      [{ id: "c1", wireName: "sound", params: { action: "next" } }],
      [{ id: "c2", wireName: "sound", params: { action: "next", level: 40 } }],
      [{ id: "c3", wireName: "sound", params: { action: "next" } }],
    ];
    let stepIdx = 0;

    await runSharedToolLoop({
      functions: makeFunctions(() => {
        calls += 1;
        return `Skipped track #${calls}`;
      }),
      userPrompt: "Skip to the next song",
      executeStep: async () => {
        const next = scriptedSteps[stepIdx++];
        if (next) return { text: "", toolCalls: next };
        return { text: "Skipped to the next song.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        seenExecutions.push([...execs]);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(calls).toBe(1);
    expect(seenExecutions[0]?.[0]?.status).toBe("executed");
    expect(seenExecutions[1]?.[0]?.status).toBe("skipped-duplicate");
    expect(seenExecutions[1]?.[0]?.resultText).toContain("already succeeded 1 time(s)");
    expect(seenExecutions[2]?.[0]?.status).toBe("skipped-duplicate");
  });

  it("allows explicitly requested repeat counts (e.g. Skip 3 tracks) and blocks the 4th", async () => {
    let calls = 0;
    const statuses: string[] = [];
    let stepIdx = 0;

    await runSharedToolLoop({
      functions: makeFunctions(() => {
        calls += 1;
        return `Track skip ${calls}`;
      }),
      userPrompt: "Skip 3 tracks",
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx <= 4) {
          return { text: "", toolCalls: [{ id: `s${stepIdx}`, wireName: "sound", params: { action: "next" } }] };
        }
        return { text: "Skipped 3 tracks.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        for (const e of execs) statuses.push(e.status);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(calls).toBe(3);
    expect(statuses).toEqual(["executed", "executed", "executed", "skipped-duplicate"]);
  });

  it("does not lock out retries after failed or declined tool executions", async () => {
    let attempts = 0;
    const statuses: string[] = [];
    let stepIdx = 0;

    await runSharedToolLoop({
      functions: makeFunctions(() => {
        attempts += 1;
        if (attempts === 1) throw new Error("temporary failure");
        if (attempts === 2) return "The user said no — leave it alone for now.";
        return "Skipped successfully.";
      }),
      userPrompt: "Skip to the next song",
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx <= 4) {
          return { text: "", toolCalls: [{ id: `r${stepIdx}`, wireName: "sound", params: { action: "next" } }] };
        }
        return { text: "Done.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        for (const e of execs) statuses.push(e.status);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(attempts).toBe(3);
    expect(statuses).toEqual(["error", "executed", "executed", "skipped-duplicate"]);
  });

  it("exempts read-only observational tools and read-only sub-actions from deduplication", async () => {
    expect(buildToolActionDedupKey("look_at_screen", {})).toBeNull();
    expect(buildToolActionDedupKey("read_file", { path: "notes.txt" })).toBeNull();
    expect(buildToolActionDedupKey("sound", { action: "get_volume" })).toBeNull();
    expect(buildToolActionDedupKey("windows", { action: "list" })).toBeNull();

    let screenCalls = 0;
    let readCalls = 0;
    let volCalls = 0;
    let winCalls = 0;
    const statuses: string[] = [];
    let stepIdx = 0;

    const tools = {
      look_at_screen: {
        description: "Look at screen",
        params: { type: "object", properties: {} },
        handler: (() => `screen-${++screenCalls}`) as never,
      },
      read_file: {
        description: "Read file",
        params: { type: "object", properties: { path: { type: "string" } } },
        handler: (() => `read-${++readCalls}`) as never,
      },
      sound: {
        description: "Sound",
        params: { type: "object", properties: { action: { type: "string" } } },
        handler: (() => `vol-${++volCalls}`) as never,
      },
      windows: {
        description: "Windows",
        params: { type: "object", properties: { action: { type: "string" } } },
        handler: (() => `win-${++winCalls}`) as never,
      },
    } as unknown as ChatSessionModelFunctions;

    await runSharedToolLoop({
      functions: tools,
      userPrompt: "Check the screen, file, volume, and windows",
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx <= 2) {
          return {
            text: "",
            toolCalls: [
              { id: `l${stepIdx}`, wireName: "look_at_screen", params: {} },
              { id: `r${stepIdx}`, wireName: "read_file", params: { path: "notes.txt" } },
              { id: `s${stepIdx}`, wireName: "sound", params: { action: "get_volume" } },
              { id: `w${stepIdx}`, wireName: "windows", params: { action: "list" } },
            ],
          };
        }
        return { text: "Checked.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        for (const e of execs) statuses.push(e.status);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(screenCalls).toBe(2);
    expect(readCalls).toBe(2);
    expect(volCalls).toBe(2);
    expect(winCalls).toBe(2);
    expect(statuses.every((s) => s === "executed")).toBe(true);
  });

  it("allows re-running run_command after a workspace mutation while still deduping consecutive identical commands", async () => {
    expect(buildToolActionDedupKey("run_command", { command: "npm test", why: "first check" })).toBe(
      buildToolActionDedupKey("run_command", { command: "npm test", why: "second check" }),
    );

    const runResults: string[] = [];
    const statuses: string[] = [];
    let stepIdx = 0;

    const tools = {
      run_command: {
        description: "Run shell command",
        params: {
          type: "object",
          properties: { command: { type: "string" }, why: { type: "string" } },
        },
        handler: (() => {
          const label = `PASS (2/2) #${runResults.length + 1}`;
          runResults.push(label);
          return label;
        }) as never,
      },
      write_file: {
        description: "Write file",
        params: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
        },
        handler: (() => "WROTE") as never,
      },
    } as unknown as ChatSessionModelFunctions;

    await runSharedToolLoop({
      functions: tools,
      userPrompt: "Run tests, apply fix, and run tests again",
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx === 1) {
          return {
            text: "",
            toolCalls: [{ id: "rc1", wireName: "run_command", params: { command: "npm test", why: "baseline" } }],
          };
        }
        if (stepIdx === 2) {
          return {
            text: "",
            toolCalls: [{ id: "rc2", wireName: "run_command", params: { command: "npm test", reason: "repeat" } }],
          };
        }
        if (stepIdx === 3) {
          return {
            text: "",
            toolCalls: [{ id: "wf1", wireName: "write_file", params: { path: "fix.ts", content: "ok" } }],
          };
        }
        if (stepIdx === 4) {
          return {
            text: "",
            toolCalls: [{ id: "rc3", wireName: "run_command", params: { command: "npm test", why: "verify" } }],
          };
        }
        return { text: "Verified.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        for (const e of execs) statuses.push(e.status);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(runResults).toEqual(["PASS (2/2) #1", "PASS (2/2) #2"]);
    expect(statuses).toEqual(["executed", "skipped-duplicate", "executed", "executed"]);
  });

  it("keeps discrete playback actions deduplicated even across set_volume", async () => {
    let nextCalls = 0;
    let volumeCalls = 0;
    const statuses: string[] = [];
    let stepIdx = 0;

    await runSharedToolLoop({
      functions: makeFunctions((params) => {
        if (params["action"] === "next") {
          nextCalls += 1;
          return `Skipped #${nextCalls}`;
        }
        volumeCalls += 1;
        return `Volume set to ${String(params["level"])}`;
      }),
      userPrompt: "Skip to the next song and set volume to 40",
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx === 1) {
          return { text: "", toolCalls: [{ id: "n1", wireName: "sound", params: { action: "next" } }] };
        }
        if (stepIdx === 2) {
          return { text: "", toolCalls: [{ id: "v1", wireName: "sound", params: { action: "set_volume", level: 40 } }] };
        }
        if (stepIdx === 3) {
          return { text: "", toolCalls: [{ id: "n2", wireName: "sound", params: { action: "next" } }] };
        }
        return { text: "Skipped and set volume.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        for (const e of execs) statuses.push(e.status);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(nextCalls).toBe(1);
    expect(volumeCalls).toBe(1);
    expect(statuses).toEqual(["executed", "executed", "skipped-duplicate"]);
  });

  it("does not count FAIL output from run_command as a completed success for dedup", async () => {
    const outputs: string[] = [];
    const statuses: string[] = [];
    let stepIdx = 0;

    const tools = {
      run_command: {
        description: "Run shell command",
        params: { type: "object", properties: { command: { type: "string" } } },
        handler: (() => {
          const out = outputs.length === 0 ? "FAIL (1/2)" : "PASS (2/2)";
          outputs.push(out);
          return out;
        }) as never,
      },
    } as unknown as ChatSessionModelFunctions;

    await runSharedToolLoop({
      functions: tools,
      userPrompt: "Run tests and retry if needed",
      executeStep: async () => {
        stepIdx += 1;
        if (stepIdx <= 3) {
          return { text: "", toolCalls: [{ id: `t${stepIdx}`, wireName: "run_command", params: { command: "npm test" } }] };
        }
        return { text: "Done.", toolCalls: [] };
      },
      appendToolTurn: (_res, execs) => {
        for (const e of execs) statuses.push(e.status);
      },
      appendWrapUpPrompt: () => undefined,
    });

    expect(outputs).toEqual(["FAIL (1/2)", "PASS (2/2)"]);
    expect(statuses).toEqual(["executed", "executed", "skipped-duplicate"]);
  });
});

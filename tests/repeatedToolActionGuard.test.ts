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
});

import { describe, expect, it } from "vitest";
import { failureWords } from "../src/core/failureWords.ts";
import { classifyError } from "../src/core/selfRepair/signature.ts";
import {
  ACTION_WORDS,
  FAILURE_WORDS,
  LINK_WORDS,
  QUESTION_WORDS,
  REFUSAL_WORDS,
  TASK_STATE_WORDS,
  TASK_STATUS_WORDS,
  tryingAgainIn,
} from "../src/shared/plainWords.ts";

const everyWord = (value: unknown): string[] =>
  typeof value === "string"
    ? [value]
    : typeof value === "object" && value !== null
      ? Object.values(value).flatMap(everyWord)
      : [];

describe("the plain words of states, actions and failures", () => {
  it("calls a waiting question the same everywhere, and only that needs an answer", () => {
    expect(TASK_STATUS_WORDS.waiting_decision).toEqual({ name: "Needs your answer", tone: "care" });
    expect(TASK_STATE_WORDS.awaiting_approval).toEqual(TASK_STATUS_WORDS.waiting_decision);
    const waiting = Object.values(TASK_STATUS_WORDS).filter((words) => words.tone === "care");
    expect(waiting).toHaveLength(1);
    expect(TASK_STATUS_WORDS.running.name).toBe(TASK_STATE_WORDS.running.name);
    expect(TASK_STATUS_WORDS.completed.name).toBe(TASK_STATE_WORDS.completed.name);
  });

  it("shows no internal name, and leaves nothing empty", () => {
    const words = everyWord([
      TASK_STATUS_WORDS, TASK_STATE_WORDS, LINK_WORDS, ACTION_WORDS, QUESTION_WORDS,
      FAILURE_WORDS, REFUSAL_WORDS,
    ]); // prettier-ignore
    expect(words.length).toBeGreaterThan(80);
    for (const word of words) {
      expect(word.trim(), word).not.toBe("");
      expect(word, word).not.toMatch(
        /_|\b(?:mission|approval|daemon|station|inbox|VRAM|MCP|tokens?|econn\w*|enoent|oom)\b/i,
      );
    }
  });

  it("gives each failure one sentence and one thing to do", () => {
    for (const [name, words] of Object.entries({ ...FAILURE_WORDS, ...REFUSAL_WORDS })) {
      expect(words.sentence, name).toMatch(/^[A-Z].*\.$/);
      expect(words.suggestion, name).toMatch(/^[A-Z].*\.$/);
      expect(words.button.length, name).toBeLessThan(30);
    }
  });

  it.each([
    [
      Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), { code: "ECONNREFUSED" }),
      "econnrefused",
    ],
    [Object.assign(new Error("no such file"), { code: "ENOENT" }), "enoent"],
    [new Error("The operation timed out"), "timeout"],
    [new TypeError("x is not a function"), "programming"],
  ] as const)("finds the words for %s", (error, kind) => {
    expect(classifyError(error)).toBe(kind);
    expect(failureWords(error)).toBe(FAILURE_WORDS[kind]);
  });

  it("does not say to try again where that cannot help", () => {
    const long = new Error(
      "request (9000 tokens) exceeds the available context size (8192 tokens)",
    );
    expect(failureWords(long)).toBe(REFUSAL_WORDS["too-long"]);
    expect(failureWords(long).button).not.toBe(ACTION_WORDS.tryAgain);
  });

  it("has words for anything at all", () => {
    for (const odd of [undefined, null, "text", 7, {}, new Error("")]) {
      expect(failureWords(odd).sentence).not.toBe("");
    }
  });

  it("counts down in whole seconds, never below one", () => {
    expect(tryingAgainIn(5)).toBe("Trying again in 5 seconds.");
    expect(tryingAgainIn(0.2)).toBe("Trying again in 1 second.");
  });
});

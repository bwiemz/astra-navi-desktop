import { describe, expect, it } from "vitest";
import { classifyVerifiableSentences } from "../src/core/runtimeTruth.ts";
import {
  ACTION_COMPLETION_CLAIM_RES,
  HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN,
  isHonestFailureOrNegation,
  matchNotGuardedByPassivePrefix,
} from "../src/core/runtimeTruth/claimPatterns.ts";
import { checkPatterns, getTruthChecksReady } from "../src/core/truthCheckWarmUp.ts";

/** The patterns used while `run` runs. */
function patternsUsed(run: () => void): Set<RegExp> {
  const used = new Set<RegExp>();
  const { exec } = RegExp.prototype;
  const { test } = RegExp.prototype;
  RegExp.prototype.exec = function (text: string) {
    used.add(this);
    return exec.call(this, text);
  };
  RegExp.prototype.test = function (text: string) {
    used.add(this);
    return test.call(this, text);
  };
  try {
    run();
  } finally {
    RegExp.prototype.exec = exec;
    RegExp.prototype.test = test;
  }
  return used;
}

describe("getting the checks on what she says ready ahead", () => {
  it("knows every pattern of theirs that takes long to compile", () => {
    const used = patternsUsed(() => {
      classifyVerifiableSentences(
        "Quiet so far, thanks. I opened the file, and then saved it for you. It isn't sent yet, but both tests passed.",
      );
    });
    const known = new Set(checkPatterns());
    const large = [...used].filter((pattern) => pattern.source.length > 2_000);
    expect(large.length).toBeGreaterThan(15);
    expect(large.filter((pattern) => !known.has(pattern)).map((re) => re.source)).toEqual([]);
  });

  it("holds none so large that compiling it alone keeps others waiting", () => {
    for (const pattern of checkPatterns()) expect(pattern.source.length).toBeLessThan(10_000);
  });

  it("compiles a long list of verbs once, and not for each way to say who did it", () => {
    const long = ACTION_COMPLETION_CLAIM_RES.map((pattern) => pattern.source).filter((source) =>
      source.includes(HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN),
    );
    expect(long).toHaveLength(5);
    for (const source of long) {
      const before = source.slice(0, source.indexOf(HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN));
      expect(before).toMatch(/\(\?=(?:\(\?:)?$/);
    }
  });

  it("uses each a little at a time, once, and leaves them as they were", async () => {
    let others = 0;
    const timer = setInterval(() => (others += 1), 1);
    const first = getTruthChecksReady();
    expect(getTruthChecksReady()).toBe(first);
    await first;
    clearInterval(timer);
    expect(others).toBeGreaterThan(10);
    expect(checkPatterns().map((pattern) => pattern.lastIndex)).toEqual(
      checkPatterns().map(() => 0),
    );
  });
});

describe("a claim found by one pattern of several", () => {
  it.each([
    ["you saved it, and I deployed it", false],
    ["I deployed it, and you saved it", true],
    ["nothing happened", false],
  ])("goes by the first that is said: %s", (sentence, claimed) => {
    const parts = [/deployed/, /saved/];
    expect(matchNotGuardedByPassivePrefix(parts, sentence)).toBe(claimed);
    expect(matchNotGuardedByPassivePrefix(/deployed|saved/, sentence)).toBe(claimed);
  });

  it.each([
    "I've just force-pushed the branch.",
    "The staging branch was fast-forwarded.",
    "Okay, redeployed it.",
    "I've paused the music.",
    "Moved the meeting to Friday.",
    "I've submitted the form.",
    "I fixed the build.",
    "I've copied it to your desktop.",
    "Muted the notifications.",
    "カレンダーに追加しました。",
    "All 12 tests passed.",
    "已经为您保存",
  ])("still sees that something is said to be done: %s", (sentence) => {
    expect(matchNotGuardedByPassivePrefix(ACTION_COMPLETION_CLAIM_RES, sentence)).toBe(true);
  });

  it.each([
    ["I couldn't do it.", true],
    ["It isn't force-pushed yet.", true],
    ["Don't re-deploy it.", true],
    ["It never deployed.", true],
    ["Not cherry-picked, sorry.", true],
    ["Error: no such file", true],
    ["没有保存", true],
    ["It is all done.", false],
    ["I force-pushed it.", false],
  ])("still sees what is said not to be done: %s", (sentence, denied) => {
    expect(isHonestFailureOrNegation(sentence)).toBe(denied);
  });
});

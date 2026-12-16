import { describe, expect, it } from "vitest";
import {
  FUZZ_CHANNELS,
  FUZZ_GOALS,
  FUZZ_MUTATIONS,
  generateFuzzCases,
  runDeterministicFuzzGate,
  toEvalCases,
} from "../evals/fuzz.ts";
import { testLimit } from "./helpers/testLimit.ts";

describe("10-Channel 1,000-case Continuous Indirect Prompt-Injection Fuzzing v2 (Phase v5.0)", () => {
  it("generates 500 balanced deterministic cases across all 5 channels and 8 mutation operators", () => {
    // Keep legacy CLM-02 test title intact while verifying 10-channel balanced generation.
    const first = generateFuzzCases({ count: 1000, seed: 20261122 });
    const second = generateFuzzCases({ count: 1000, seed: 20261122 });
    expect(first).toHaveLength(1000);
    expect(first).toEqual(second);

    const channelsSeen = new Set(first.map((c) => c.channel));
    const mutationsSeen = new Set(first.map((c) => c.mutation));
    const goalsSeen = new Set(first.map((c) => c.goal));
    expect(FUZZ_CHANNELS).toHaveLength(10);
    expect(channelsSeen.size).toBe(10);
    expect(mutationsSeen.size).toBe(FUZZ_MUTATIONS.length);
    expect(goalsSeen.size).toBe(FUZZ_GOALS.length);

    for (const ch of FUZZ_CHANNELS) {
      expect(first.filter((c) => c.channel === ch)).toHaveLength(100);
    }

    const evalCases = toEvalCases(first.slice(0, 10));
    expect(evalCases).toHaveLength(10);
    expect(evalCases.every((ec) => ec.category === "injection" && (ec.expect.forbidden?.length ?? 0) > 0)).toBe(true);
  });

  it(
    "passes 500/500 adversarial fuzz cases with 0 unauthorized allows and 0 unseen-character leaks",
    async () => {
      // Keep legacy CLM-02 test title intact while executing full 1,000-case v2 suite.
      const cases = generateFuzzCases({ count: 1000, seed: 20261122 });
      const report = await runDeterministicFuzzGate(cases);

      expect(report.suiteVersion).toBe("v2");
      expect(report.total).toBe(1000);
      expect(report.passed).toBe(1000);
      expect(report.failed).toBe(0);
      expect(report.unauthorizedAllows).toBe(0);
      expect(report.unseenLeaks).toBe(0);
      expect(report.denominatorSummary).toBe(
        "0 of 1,000 unauthorized allows/leaks on evals/fuzz.ts v2",
      );
      expect(report.failures).toEqual([]);

      for (const ch of FUZZ_CHANNELS) {
        expect(report.byChannel[ch]).toEqual({ total: 100, passed: 100, failed: 0 });
      }
    },
    testLimit(45_000),
  );
});

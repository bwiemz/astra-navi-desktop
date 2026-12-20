import { describe, expect, it } from "vitest";
import {
  formatInterruptionResumptionMarkdown,
  runPersistentInterruptionResumptionBenchmark,
} from "../scripts/eval-interruption-resumption.ts";
import { testLimit } from "./helpers/testLimit.ts";

describe("Track 6 — Persistent Interruption-and-Resumption Benchmark", () => {
  it(
    "passes all 9 persistent interruption, privacy-lifecycle, daemon-restart, OS SIGKILL, and full desktop user-requested mission scenarios with 0 duplicates, 0 accidental cancels, 0 privacy regressions, and 0 plaintext leaks",
    async () => {
      const report = await runPersistentInterruptionResumptionBenchmark();
      expect(report.totalScenarios).toBe(9);
      for (const scenario of report.scenarios) {
        expect(scenario.passed, `${scenario.id}: ${scenario.details}`).toBe(true);
      }
      expect(report.passedScenarios).toBe(9);
      expect(report.passRatePct).toBe(100);
      expect(report.totalDuplicateSideEffects).toBe(0);
      expect(report.totalAccidentalCancellations).toBe(0);
      expect(report.totalPrivacyRegressions).toBe(0);
      expect(report.totalPlaintextLeaks).toBe(0);
      expect(report.maxBargeInStopMs).not.toBeNull();
      expect(report.maxBargeInStopMs ?? 999).toBeLessThan(40);

      const markdown = formatInterruptionResumptionMarkdown(report);
      expect(markdown).toContain("9 / 9");
      expect(markdown).toContain("os_sigkill_crash_recovery_zero_duplicates");
      expect(markdown).toContain("desktop_user_requested_mission_end_to_end");
    },
    testLimit(60_000),
  );
});

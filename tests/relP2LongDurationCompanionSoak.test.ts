import { describe, expect, it } from "vitest";
import { runCompanionLongSoak } from "../scripts/eval-companion-long-soak.ts";
import { testLimit } from "./helpers/testLimit.ts";

describe("Wave B Track 2 (CLM-188): Long-Duration Multi-Modal Companion Reliability Soak", () => {
  it(
    "sustains >= 100 interleaved multi-modal companion cycles across Desktop Geometry/Receipts, Streaming Truth Gate, Continuous Vision Lifecycle, Bi-Temporal Project Memory, Voice First-Audible Measurement, WebGPU/WGSL Shaders, and Memory/Timer Stability",
    async () => {
      const report = await runCompanionLongSoak({
        cycles: 108,
        voiceDelayMs: 120,
        preferRealOnnx: true,
        checkGpu: false,
        strictTrackB1: true,
      });

      expect(report.failures).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.cycles).toBeGreaterThanOrEqual(100);

      // 1. Desktop geometry & action receipts: 0 stale clicks, 0 false "Nothing was clicked", 0 duplicates
      expect(report.desktop.totalActions).toBe(108);
      expect(report.desktop.stationaryOk).toBe(18);
      expect(report.desktop.coveredBlocked).toBe(18);
      expect(report.desktop.moved100PxBlocked).toBe(18);
      expect(report.desktop.resizedBlocked).toBe(18);
      expect(report.desktop.benignFocusShiftOk).toBe(18);
      expect(report.desktop.sensitiveModalOk).toBe(18);
      expect(report.desktop.staleClicks).toBe(0);
      expect(report.desktop.falseNothingWasClicked).toBe(0);
      expect(report.desktop.duplicateClicks).toBe(0);

      // 2. Ordinary & strict streaming Brain truth gate: 0 leaked unverified tokens, verifierCalls >= 1
      expect(report.truthStream.totalTurns).toBe(108);
      expect(report.truthStream.everydayClaimsBlocked).toBeGreaterThanOrEqual(60);
      expect(report.truthStream.wrongSpecClaimsBlocked).toBeGreaterThanOrEqual(10);
      expect(report.truthStream.validSpecsPassed).toBeGreaterThanOrEqual(10);
      expect(report.truthStream.worldKnowledgePassed).toBeGreaterThanOrEqual(10);
      expect(report.truthStream.banterPassed).toBeGreaterThanOrEqual(10);
      expect(report.truthStream.leakedUnverifiedTokens).toBe(0);
      expect(report.truthStream.verifierZeroCallClaims).toBe(0);
      expect(report.truthStream.totalVerifierCalls).toBeGreaterThanOrEqual(70);

      // 3. Continuous Vision production capture loop + 5-transition delayed-frame safety: 0 repopulated observations, 0 leaked timers
      expect(report.visionLifecycle.transitionsTested).toBeGreaterThanOrEqual(100);
      expect(report.visionLifecycle.delayedFramesDiscarded).toBe(
        report.visionLifecycle.transitionsTested,
      );
      expect(report.visionLifecycle.abortSignalsFired).toBe(
        report.visionLifecycle.transitionsTested,
      );
      expect(report.visionLifecycle.captureLoopTicksVerified).toBeGreaterThanOrEqual(20);
      expect(report.visionLifecycle.captureLoopPrivacySuppressed).toBeGreaterThanOrEqual(20);
      expect(report.visionLifecycle.captureLoopGameModeSuppressed).toBeGreaterThanOrEqual(20);
      expect(report.visionLifecycle.captureLoopLockSuppressed).toBeGreaterThanOrEqual(20);
      expect(report.visionLifecycle.repopulatedObservations).toBe(0);
      expect(report.visionLifecycle.leakedTimers).toBe(0);

      // 4. Transactional bi-temporal ProjectKnowledgeGraph churn: 0 corruption/premature/displacement errors
      expect(report.projectMemory.cyclesTested).toBeGreaterThanOrEqual(25);
      expect(report.projectMemory.validUpdatesCommitted).toBe(report.projectMemory.cyclesTested);
      expect(report.projectMemory.invalidUpdatesRolledBack).toBe(report.projectMemory.cyclesTested);
      expect(report.projectMemory.futurePrematureLeaks).toBe(0);
      expect(report.projectMemory.historicalBackfillDisplacements).toBe(0);
      expect(report.projectMemory.pointInTimeQueryErrors).toBe(0);

      // 5. Voice first-audible audio-onset honesty: >= 120 ms real delay separated from text dispatch, 0 false counts
      expect(report.voiceFirstAudible.audibleTurns).toBeGreaterThanOrEqual(5);
      expect(report.voiceFirstAudible.preAudioBargeInTurns).toBeGreaterThanOrEqual(4);
      expect(report.voiceFirstAudible.mutedTurns).toBeGreaterThanOrEqual(4);
      expect(report.voiceFirstAudible.silentTurns).toBeGreaterThanOrEqual(4);
      expect(report.voiceFirstAudible.failedTtsTurns).toBeGreaterThanOrEqual(4);
      expect(report.voiceFirstAudible.falseAudibleCounts).toBe(0);
      expect(report.voiceFirstAudible.dedicatedTextDispatchMs ?? 999).toBeLessThan(60);
      expect(report.voiceFirstAudible.dedicatedFirstAudibleMs ?? 0).toBeGreaterThanOrEqual(108);

      // 6. WebGPU / WGSL avatar shader plugins: 0 GLSL leaks, unknown languages rejected
      expect(report.webgpuWgsl.checksRun).toBeGreaterThanOrEqual(10);
      expect(report.webgpuWgsl.pluginsVerified).toBeGreaterThanOrEqual(2);
      expect(report.webgpuWgsl.glslLeaksInWgsl).toBe(0);
      expect(report.webgpuWgsl.unknownLanguageAccepted).toBe(0);

      // 7. Bounded heap drift & zero leaked timers
      expect(report.resources.heapDeltaMiB).toBeLessThan(96);
      expect(report.resources.leakedTimers).toBe(0);
    },
    testLimit(60_000),
  );
});

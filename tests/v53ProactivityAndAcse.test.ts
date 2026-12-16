import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AttentionArbiter } from "../src/core/attention.ts";
import {
  ACSE_LIVE_VOICE_FORBIDDEN,
  AcseLiveVoiceForbiddenError,
  assertAcseTurnModeAllowed,
  AsyncAcseCalibrator,
  clusterSemanticSamples,
  computeSplitConformalQuantile,
  evaluateAcseCalibrationCoverage,
  type AcseCalibrationItem,
} from "../src/core/asyncAcseCalibration.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { InterruptionTelemetryStore } from "../src/core/interruptionTelemetry.ts";
import {
  buildCausalChronologicalTraces,
  evaluateInterruptionPromotionGate,
  ProactiveInterruptionController,
  splitChronologicalTraces,
} from "../src/core/proactiveInterruptionController.ts";
import { runV53WorldProactivityEval } from "../scripts/eval-v53-world-proactivity.ts";
import { testLimit } from "./helpers/testLimit.ts";

const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("Phase v5.3 Track 1: Real-Data Proactive Interruption Controller", () => {
  it("defaults to v4_heuristic_fallback, trains chronologically on sealed interruption-log.enc, and enforces kill-criterion auto-fallback", async () => {
    const dir = await makeTempDir("astra-v53-proactivity-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = new InterruptionTelemetryStore({ encryptedStore: enc });

    const controller = new ProactiveInterruptionController();
    expect(controller.activePolicy).toBe("v4_heuristic_fallback");

    // Populate chronological owner traces (alternating welcome vs annoying contexts)
    let ts = Date.parse("2026-12-01T08:00:00.000Z");
    for (let i = 0; i < 60; i += 1) {
      const welcome = i % 2 === 0;
      ts += welcome ? 35 * 60_000 : 2 * 60_000;
      await store.recordInterruption({
        triggerCategory: welcome ? "build_result" : "proactive_checkin",
        foregroundAppCategory: welcome ? "terminal" : "media_creative",
        gameModeActive: false,
        attentionState: "idle_at_desk",
        decision: "deliver_desktop",
        userReaction: welcome ? "engaged" : "dismissed",
        reactionLatencyMs: welcome ? 3_000 : 1_500,
        nowMs: ts,
      });
    }

    // Verify strict chronological split (no timestamp leakage!)
    const events = await store.listEvents();
    const traces = buildCausalChronologicalTraces(events);
    const split = splitChronologicalTraces(traces, 0.7);
    expect(split.chronologicalSplitValid).toBe(true);
    const lastTrainTs = split.train[split.train.length - 1]?.timestampMs ?? Number.POSITIVE_INFINITY;
    const firstValTs = split.validation[0]?.timestampMs ?? Number.NEGATIVE_INFINITY;
    expect(lastTrainTs).toBeLessThanOrEqual(firstValTs);

    // Train & graduate strictly from InterruptionTelemetryStore (`interruption-log.enc`)
    const report = await controller.trainAndEvaluateFromStore(store);
    expect(report.chronologicalSplitValid).toBe(true);
    expect(report.gate.graduated).toBe(true);
    expect(controller.activePolicy).toBe("calibrated_contextual_v53");
    expect(report.gate.candidateMetrics.meanNetUtility).toBeGreaterThan(
      report.gate.baselineMetrics.meanNetUtility,
    );
    expect(report.gate.candidateMetrics.falseInterruptionRate).toBeLessThan(
      report.gate.baselineMetrics.falseInterruptionRate,
    );

    // Plug into AttentionArbiter: defers annoying proactive_checkin in media_creative,
    // admits welcome build_result in terminal, and NEVER overrides gameMode / deep_focus!
    const arbiter = new AttentionArbiter({ interruptionController: controller });
    const deferred = arbiter.route(
      { id: "chk-1", kind: "proactive_checkin", urgency: "digestible", text: "Want a tip?" },
      {
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 5,
        phoneOnLan: false,
        activeApp: "Blender",
      },
    );
    expect(deferred.action).toBe("queue_digest");

    const admitted = arbiter.route(
      { id: "bld-1", kind: "build_result", urgency: "timely", text: "Build passed!" },
      {
        gameActive: false,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 5,
        phoneOnLan: false,
        activeApp: "alacritty",
      },
    );
    expect(admitted.action).toBe("deliver_desktop");

    const gameHushed = arbiter.route(
      { id: "bld-game", kind: "build_result", urgency: "timely", text: "Build passed!" },
      {
        gameActive: true,
        voiceActive: false,
        screenLocked: false,
        idleSeconds: 0,
        phoneOnLan: false,
        activeApp: "Cyberpunk 2077",
      },
    );
    expect(gameHushed.action).toBe("queue_digest");

    // Non-finite metrics & NaN gate parameters fail closed to v4_heuristic_fallback!
    for (const badInput of [
      {
        baselineMetrics: report.gate.baselineMetrics,
        candidateMetrics: { ...report.gate.candidateMetrics, meanNetUtility: Number.NaN },
        totalLabeledSamples: 60,
        validationSamples: 18,
        chronologicalSplitValid: true,
      },
      {
        baselineMetrics: report.gate.baselineMetrics,
        candidateMetrics: report.gate.candidateMetrics,
        totalLabeledSamples: 5,
        validationSamples: 2,
        minTotalSamples: Number.NaN,
        minValidationSamples: Number.NaN,
        chronologicalSplitValid: true,
      },
      {
        baselineMetrics: report.gate.baselineMetrics,
        candidateMetrics: report.gate.candidateMetrics,
        totalLabeledSamples: 60,
        validationSamples: 18,
        minUtilityGain: Number.NaN,
        chronologicalSplitValid: true,
      },
      {
        baselineMetrics: report.gate.baselineMetrics,
        candidateMetrics: { ...report.gate.candidateMetrics, gameModeDesktopInterruptions: Number.NaN },
        totalLabeledSamples: 60,
        validationSamples: 18,
        chronologicalSplitValid: true,
      },
    ]) {
      const badGate = evaluateInterruptionPromotionGate(badInput);
      expect(badGate.graduated).toBe(false);
      expect(badGate.activePolicy).toBe("v4_heuristic_fallback");
    }

    // Blocker 3 regression: NaN / Infinity urgencyScore MUST fail closed (shouldDefer: true) under Game Mode & Deep Focus!
    for (const badUrgency of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const gameNaN = controller.evaluateForAttentionArbiter({
        triggerCategory: "build_result",
        foregroundAppCategory: "game",
        attentionState: "gaming",
        gameModeActive: true,
        timeSinceLastInterruptionMs: 3_600_000,
        urgencyScore: badUrgency,
      });
      expect(gameNaN.hardBoundActive).toBe(true);
      expect(gameNaN.shouldDefer).toBe(true);

      const focusNaN = controller.evaluateForAttentionArbiter({
        triggerCategory: "build_result",
        foregroundAppCategory: "ide_editor",
        attentionState: "deep_focus",
        gameModeActive: false,
        timeSinceLastInterruptionMs: 3_600_000,
        urgencyScore: badUrgency,
      });
      expect(focusNaN.hardBoundActive).toBe(true);
      expect(focusNaN.shouldDefer).toBe(true);
    }

    // Manual rollback returns to v4_heuristic_fallback immediately
    controller.rollbackToV4Heuristic("unit_test_rollback");
    expect(controller.activePolicy).toBe("v4_heuristic_fallback");
  });
});

describe("Phase v5.3 Track 1: Offline / Async-Only Multi-Sample ACSE (arXiv:2605.04295)", () => {
  it("hard-blocks live_voice, interactive_voice, and invalid turnModes with ACSE_LIVE_VOICE_FORBIDDEN and 0 samples drawn", async () => {
    const calibrator = new AsyncAcseCalibrator();
    let sampleCalls = 0;
    const sampler = async (): Promise<string> => {
      sampleCalls += 1;
      return "unexpected sample";
    };

    for (const forbiddenMode of [
      "live_voice",
      "interactive_voice",
      "",
      "constructor",
      "realtime",
    ] as const) {
      expect(() => assertAcseTurnModeAllowed(forbiddenMode)).toThrow(AcseLiveVoiceForbiddenError);
      const outcome = await calibrator.verify({
        turnMode: forbiddenMode as unknown as "live_voice",
        sampleCount: 8,
        sampleCandidate: sampler,
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.blocked).toBe(true);
        expect(outcome.errorCode).toBe(ACSE_LIVE_VOICE_FORBIDDEN);
        expect(outcome.samplesDrawn).toBe(0);
      }
    }
    expect(sampleCalls).toBe(0);

    // Allowed async mode succeeds cleanly
    const allowed = await calibrator.verify({
      turnMode: "async_high_stakes",
      prebuiltSamples: [
        { text: "Port 8443 is configured for TLS.", meanLogprob: -0.08 },
        { text: "TLS is configured on port 8443.", meanLogprob: -0.09 },
        { text: "Configured TLS port 8443.", meanLogprob: -0.1 },
      ],
    });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.clustering.clusters.length).toBe(1);
      expect(allowed.samplesDrawn).toBe(3);
    }
  });

  it("separates competing numeric answers during semantic clustering and computes exact (n+1) split-conformal quantile", async () => {
    const clustering = await clusterSemanticSamples([
      "The release port is 8443.",
      "Release port 8443 is active.",
      "The release port is 9000.",
    ]);
    expect(clustering.clusters.length).toBe(2);
    expect(clustering.clusters[0]?.count).toBe(2);
    expect(clustering.clusters[1]?.count).toBe(1);

    // Exact finite-sample (n+1) rank: n=99, alpha=0.10 -> ceil(100 * 0.90) = 90th smallest
    const scores = Array.from({ length: 99 }, (_, idx) => (idx + 1) / 100);
    const q = computeSplitConformalQuantile(scores, 0.1);
    expect(q.finiteSampleRank).toBe(90);
    expect(q.qHat).toBeCloseTo(0.9, 5);

    // Invalid alpha fails closed
    expect(() => computeSplitConformalQuantile(scores, Number.NaN)).toThrow();
    expect(() => computeSplitConformalQuantile(scores, 0)).toThrow();
    expect(() => computeSplitConformalQuantile(scores, 1)).toThrow();
  });

  it(
    "achieves empirical miscoverage within alpha +/- 0.02 on >= 400 calibration + >= 400 test items in live eval",
    async () => {
      const full = await runV53WorldProactivityEval();
      expect(full.proactiveInterruptionController.passed).toBe(true);
      expect(full.asyncAcseCalibration.passed).toBe(true);
      expect(full.asyncAcseCalibration.liveVoiceBlocked).toBe(true);
      expect(full.asyncAcseCalibration.interactiveVoiceBlocked).toBe(true);
      expect(full.asyncAcseCalibration.liveVoiceSamplesDrawn).toBe(0);
      expect(full.asyncAcseCalibration.monotoneQHat).toBe(true);
      for (const row of full.asyncAcseCalibration.alphaResults) {
        expect(row.calibrationCount).toBeGreaterThanOrEqual(400);
        expect(row.testCount).toBeGreaterThanOrEqual(400);
        expect(row.withinTolerance).toBe(true);
        expect(row.miscoverageAbsError).toBeLessThanOrEqual(0.02);
      }

      // Smoke-check direct background_audit mode evaluation
      const smallItems: AcseCalibrationItem[] = Array.from({ length: 30 }, (_, i) => ({
        id: `bg-${i}`,
        samples: [
          { text: `checksum ${100 + i} verified`, meanLogprob: -0.05 },
          { text: `verified checksum ${100 + i}`, meanLogprob: -0.06 },
        ],
        groundTruth: `checksum ${100 + i} verified`,
      }));
      const bgEval = await evaluateAcseCalibrationCoverage({
        turnMode: "background_audit",
        calibrationItems: smallItems.slice(0, 20),
        testItems: smallItems.slice(20),
        alpha: 0.1,
      });
      expect(bgEval.testCount).toBe(10);
    },
    testLimit(30_000),
  );
});

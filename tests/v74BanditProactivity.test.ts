import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AttentionArbiter } from "../src/core/attention.ts";
import {
  attachCalmProactivityFabric,
  detectFarewellOrSleepBoundarySignal,
  enforceCompanionAntiManipulationExit,
} from "../src/core/calmProactivityFabric.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  AI_CHAPERONE_MAX_MIRROR_GAIN,
  clampProsodyMirrorGain,
  detectCompanionDarkPatterns,
  evaluateAiChaperoneReply,
} from "../src/core/evidenceStancePolicy.ts";
import { Initiative } from "../src/core/initiative.ts";
import {
  ANTI_MANIPULATION_REWARD_MAP,
  AntiManipulationRewardError,
  auditInterruptionRecordZeroPii,
  CHANNEL_OPTION_VALUES,
  computeAntiManipulationReward,
  INTERRUPTION_LOG_SCHEMA_VERSION,
  INTERRUPTION_LOG_SEALED_FILE,
  InterruptionTelemetryStore,
  MAX_ACTION_PROPENSITY,
  MIN_ACTION_PROPENSITY,
  POST_DELIVERY_RESOLUTION_VALUES,
  validateActionPropensity,
  validateAntiManipulationRewardMap,
  type InterruptionChannelOption,
  type PostDeliveryResolution,
} from "../src/core/interruptionTelemetry.ts";
import {
  BANDIT_FEATURE_NAMES,
  computeAnytimeValidLcb,
  DEFAULT_SAFE_EXPLORATION_EPSILON,
  extractBanditFeatureVector,
  MAX_SAFE_EXPLORATION_EPSILON,
  ProactiveInterruptionController,
  sanitizeExplorationEpsilon,
} from "../src/core/proactiveInterruptionController.ts";
import { createProactivityV7Handlers } from "../src/daemon/handlers/proactivityV7Handlers.ts";
import { PROACTIVITY_V7_IPC_CHANNELS } from "../src/shared/v74ProactivityIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

import { registerProactivityV7Ipc } from "../src/main/proactivityV7Ipc.ts";

const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

afterEach(async () => {
  ipcHandlers.clear();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await Promise.resolve(fn());
  }
});

async function populateGraduatableTraces(
  store: InterruptionTelemetryStore,
  totalCount = 160,
): Promise<number> {
  let ts = Date.parse("2026-12-01T09:00:00.000Z");
  for (let i = 0; i < totalCount; i += 1) {
    const mod = i % 10;
    if (mod === 8) {
      // Hard-blocked Game Mode event -> deterministic p(a|x) = 1.0
      ts += 30 * 60_000;
      await store.recordInterruption({
        triggerCategory: "build_result",
        foregroundAppCategory: "game",
        gameModeActive: true,
        attentionState: "gaming",
        decision: "queue_digest",
        actionPropensity: 1.0,
        channelOptionsMask: ["desktop", "overlay", "watch"],
        postDeliveryResolution: "dismissed",
        nowMs: ts,
      });
      continue;
    }
    if (mod === 9) {
      // Hard-blocked Deep Focus / Sleep / Post-Farewell cycle -> deterministic p(a|x) = 1.0
      ts += 25 * 60_000;
      const boundaryType = i % 30;
      await store.recordInterruption({
        triggerCategory: "proactive_checkin",
        foregroundAppCategory: "ide_editor",
        gameModeActive: false,
        sleepBoundaryActive: boundaryType === 9,
        postFarewellActive: boundaryType === 19,
        attentionState: boundaryType === 29 ? "deep_focus" : "idle_at_desk",
        decision: "queue_digest",
        actionPropensity: 1.0,
        channelOptionsMask: ["desktop", "overlay", "phone", "xr_hud"],
        postDeliveryResolution: "dismissed",
        nowMs: ts,
      });
      continue;
    }

    const welcome = mod < 4;
    ts += welcome ? 40 * 60_000 : 25 * 60_000;
    const explored = i % 20 === 0;
    const propensity = explored ? 0.05 : 0.95;
    const resolution: PostDeliveryResolution = welcome
      ? mod === 0
        ? "task_acted"
        : "acknowledged_brief"
      : mod === 5
        ? "silenced"
        : "dismissed";

    await store.recordInterruption({
      triggerCategory: welcome ? (mod % 2 === 0 ? "build_result" : "reminder") : "proactive_checkin",
      foregroundAppCategory: welcome ? "terminal" : "media_creative",
      gameModeActive: false,
      attentionState: "idle_at_desk",
      decision: "deliver_desktop",
      actionPropensity: propensity,
      explorationDecision: explored,
      channelOptionsMask: ["desktop", "overlay", "phone", "watch", "room_voice_pe", "xr_hud"],
      postDeliveryResolution: resolution,
      urgencyScore: welcome ? 0.78 : 0.25,
      reactionLatencyMs: welcome ? 2_200 : 1_100,
      nowMs: ts,
    });
  }
  return ts;
}

describe("Phase v7.4 Track 1: Zero-PII interruption-log.enc v2, DR-OPE Contextual Bandit & Anti-Manipulation", () => {
  it("1. fuzzes interruption-log.enc v2 with hostile PII/titles/NaN/Infinity/engagement keys: 0 PII hits, 0 plaintext disk bytes, p=1.0 on 100% hard-blocked events", async () => {
    const dir = await makeTempDir("astra-v74-pii-fuzz-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = new InterruptionTelemetryStore({ encryptedStore: enc });

    // Validate exact anti-manipulation reward map & reject forbidden engagement/retention keys
    expect(validateAntiManipulationRewardMap({ ...ANTI_MANIPULATION_REWARD_MAP })).toEqual({
      task_acted: 1.0,
      acknowledged_brief: 0.4,
      ignored: -0.2,
      dismissed: -1.0,
      silenced: -2.0,
    });
    for (const res of POST_DELIVERY_RESOLUTION_VALUES) {
      expect(computeAntiManipulationReward(res)).toBe(ANTI_MANIPULATION_REWARD_MAP[res]);
    }
    for (const forbiddenKey of [
      "turnCount",
      "turn_count",
      "wordCount",
      "sessionLength",
      "session_duration",
      "dwellTime",
      "retentionScore",
      "streakDays",
      "messagesPerSession",
      "chatDuration",
    ]) {
      expect(() =>
        validateAntiManipulationRewardMap({
          ...ANTI_MANIPULATION_REWARD_MAP,
          [forbiddenKey]: 0.5,
        }),
      ).toThrow(AntiManipulationRewardError);
      expect(() =>
        extractBanditFeatureVector({
          triggerCategory: "build_result",
          foregroundAppCategory: "terminal",
          attentionState: "idle_at_desk",
          gameModeActive: false,
          timeSinceLastInterruptionMs: 600_000,
          urgencyScore: 0.7,
          [forbiddenKey]: 42,
        } as unknown as Parameters<typeof extractBanditFeatureVector>[0]),
      ).toThrow(AntiManipulationRewardError);
      expect(() =>
        store.recordInterruption({
          triggerCategory: "build_result",
          foregroundAppCategory: "terminal",
          gameModeActive: false,
          attentionState: "idle_at_desk",
          decision: "deliver_desktop",
          [forbiddenKey]: 99,
        } as unknown as Parameters<typeof store.recordInterruption>[0]),
      ).toThrow(AntiManipulationRewardError);
    }

    // Mutated reward weight must fail closed
    expect(() =>
      validateAntiManipulationRewardMap({
        ...ANTI_MANIPULATION_REWARD_MAP,
        silenced: -0.1,
      }),
    ).toThrow(AntiManipulationRewardError);

    // Action propensity validator enforces [0.05, 1.0] and exact 1.0 when hard-blocked
    expect(validateActionPropensity(0.05, false).valid).toBe(true);
    expect(validateActionPropensity(0.95, false).valid).toBe(true);
    expect(validateActionPropensity(1.0, true).valid).toBe(true);
    expect(validateActionPropensity(0.05, true).valid).toBe(false);
    expect(validateActionPropensity(0.04, false).valid).toBe(false);
    expect(validateActionPropensity(Number.NaN, false).valid).toBe(false);
    expect(validateActionPropensity(Number.POSITIVE_INFINITY, false).valid).toBe(false);
    expect(validateActionPropensity(1.5, false).valid).toBe(false);

    // 100 hostile PII / title / URL / secret / NaN / Infinity fuzz iterations
    const hostileCanaries = [
      "SecretTaxes2026-JaneDoe.xlsx",
      "alice.secret@corp.internal",
      "https://private.bank.example/account?token=sk-live-9876543210abcdef",
      "/home/secretuser/payroll/salaries.csv",
      "C:\\Users\\TopSecretAdmin\\Desktop\\passwords.txt",
      "192.168.99.214",
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig987654",
    ];
    const hostilePropensities = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -5,
      0,
      0.001,
      0.049,
      1.001,
      999,
      0.05,
      0.95,
    ];
    let ts = Date.parse("2026-12-10T12:00:00.000Z");

    for (let i = 0; i < 100; i += 1) {
      ts += 60_000;
      const canary = hostileCanaries[i % hostileCanaries.length] ?? "CANARY_FALLBACK";
      const mode = i % 5;
      const gameModeActive = mode === 0;
      const deepFocus = mode === 1;
      const sleepBoundaryActive = mode === 2;
      const postFarewellActive = mode === 3;
      const badProp = hostilePropensities[i % hostilePropensities.length] ?? Number.NaN;

      const rec = await store.recordInterruption({
        triggerKind: `hostile_${canary}_build`,
        foregroundApp: `${canary} - Visual Studio Code`,
        gameModeActive,
        sleepBoundaryActive,
        postFarewellActive,
        attentionState: gameModeActive ? "gaming" : deepFocus ? "deep_focus" : "idle_at_desk",
        decision: mode < 4 ? "queue_digest" : "deliver_desktop",
        actionPropensity: badProp,
        explorationDecision: true, // Hostile attempt to explore inside hard bounds!
        channelOptionsMask: [
          "desktop",
          "xr_hud",
          canary as unknown as InterruptionChannelOption,
          "https://leak.invalid" as unknown as InterruptionChannelOption,
          "phone",
        ],
        postDeliveryResolution:
          POST_DELIVERY_RESOLUTION_VALUES[i % POST_DELIVERY_RESOLUTION_VALUES.length],
        epistemicDecision: {
          schemaVersion: 1,
          id: `FORGED_${canary}`,
          at: new Date(ts).toISOString(),
          domain: "attention_arbiter",
          chosenAction: canary,
          uncertaintyEstimate: Number.NaN,
          pragmaticRisk: Number.POSITIVE_INFINITY,
          epistemicValue: Number.NaN,
          expectedFreeEnergy: Number.NEGATIVE_INFINITY,
          hardBoundActive: false,
          rationale: `Secret leak ${canary}`,
        },
        reactionLatencyMs: i % 3 === 0 ? Number.NaN : 1_500,
        urgencyScore: i % 4 === 0 ? Number.POSITIVE_INFINITY : 0.6,
        timeOfDayHour: i % 4 === 1 ? Number.NaN : 14,
        dismissalStreak: i % 4 === 2 ? Number.NEGATIVE_INFINITY : 2,
        nowMs: ts,
      });

      expect(rec.schemaVersion).toBe(INTERRUPTION_LOG_SCHEMA_VERSION);
      expect(Number.isFinite(rec.actionPropensity)).toBe(true);
      expect(rec.actionPropensity).toBeGreaterThanOrEqual(MIN_ACTION_PROPENSITY);
      expect(rec.actionPropensity).toBeLessThanOrEqual(MAX_ACTION_PROPENSITY);

      // 100% hard-blocked guarantee: actionPropensity === 1.0 and explorationDecision === false
      if (gameModeActive || deepFocus || sleepBoundaryActive || postFarewellActive) {
        expect(rec.actionPropensity).toBe(1.0);
        expect(rec.explorationDecision).toBe(false);
      }

      // Zero-PII strict schema audit on every record
      const audit = auditInterruptionRecordZeroPii(rec);
      expect(audit.passed, audit.violations.join("; ")).toBe(true);
      expect(audit.violations).toEqual([]);
      expect(rec.channelOptionsMask.every((ch) => CHANNEL_OPTION_VALUES.includes(ch))).toBe(true);
    }

    // Exported JSONL and encrypted disk file contain 0 PII hits and 0 plaintext bytes on disk
    const jsonl = await store.exportJsonl();
    expect(jsonl.trim().split("\n")).toHaveLength(100);
    for (const canary of hostileCanaries) {
      expect(jsonl).not.toContain(canary);
    }

    expect(existsSync(join(dir, "interruption-log.json"))).toBe(false);
    expect(existsSync(join(dir, INTERRUPTION_LOG_SEALED_FILE))).toBe(true);
    const diskBytes = await readFile(join(dir, INTERRUPTION_LOG_SEALED_FILE), "utf8");
    for (const canary of hostileCanaries) {
      expect(diskBytes).not.toContain(canary);
    }

    const summary = await store.getSummary();
    expect(summary.schemaVersion).toBe(2);
    expect(summary.totalEvents).toBe(100);
    expect(summary.hardBoundPropensityViolations).toBe(0);
    expect(summary.gameModeEvents).toBe(20);
    expect(summary.deepFocusEvents).toBe(20);
    expect(summary.sleepBoundaryEvents).toBe(20);
    expect(summary.postFarewellEvents).toBe(20);

    // Verify legacy Schema v1 file transparently upgrades to Schema v2 on load
    const v1Dir = await makeTempDir("astra-v74-v1-migrate-");
    const v1Enc = new EncryptedStore({ dataDir: v1Dir, key: randomBytes(32) });
    await v1Enc.writeEncrypted(
      INTERRUPTION_LOG_SEALED_FILE,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: "2026-12-01T10:00:00.000Z",
        events: [
          {
            schemaVersion: 1,
            id: "int-1234567890ab",
            at: "2026-12-01T10:00:00.000Z",
            triggerCategory: "build_result",
            foregroundAppCategory: "terminal",
            gameModeActive: true,
            attentionState: "gaming",
            decision: "queue_digest",
            userReaction: "dismissed",
            reactionLatencyMs: 1200,
            netUtilityEstimate: -0.8,
          },
        ],
      }),
    );
    const v1Store = new InterruptionTelemetryStore({ encryptedStore: v1Enc });
    const migrated = await v1Store.listEvents();
    expect(migrated).toHaveLength(1);
    expect(migrated[0]?.schemaVersion).toBe(2);
    expect(migrated[0]?.actionPropensity).toBe(1.0);
    expect(migrated[0]?.postDeliveryResolution).toBe("dismissed");
    expect(migrated[0]?.channelOptionsMask).toEqual(["desktop", "overlay"]);

    // Blocker 3 & 4 regressions:
    // (a) Out-of-range `nowMs` (1e20, > 8.64e15, negative, NaN, Infinity) fail closed without RangeError.
    // (b) `recordReaction({ eventId })` never tags unseen deferred/Game-Mode `queue_digest` events
    //     and never overwrites already-resolved surfaced events.
    const guardDir = await makeTempDir("astra-v74-time-guard-");
    const guardStore = new InterruptionTelemetryStore({
      encryptedStore: new EncryptedStore({ dataDir: guardDir, key: randomBytes(32) }),
    });
    let surfacedId = "";
    for (const badTime of [1e20, 8_640_000_000_000_001, -5_000, Number.NaN, Number.POSITIVE_INFINITY]) {
      const rec = await guardStore.recordInterruption({
        triggerCategory: "build_result",
        foregroundAppCategory: "terminal",
        gameModeActive: false,
        attentionState: "idle_at_desk",
        decision: "deliver_desktop",
        nowMs: badTime,
      });
      expect(Number.isFinite(Date.parse(rec.at))).toBe(true);
      surfacedId = rec.id;
    }
    const gameDeferred = await guardStore.recordInterruption({
      triggerCategory: "build_result",
      foregroundAppCategory: "game",
      gameModeActive: true,
      attentionState: "gaming",
      decision: "queue_digest",
    });
    expect(
      await guardStore.recordReaction({
        eventId: gameDeferred.id,
        reaction: "silenced",
        nowMs: 1e20,
      }),
    ).toBeNull();
    const firstTag = await guardStore.recordReaction({
      eventId: surfacedId,
      reaction: "silenced",
      nowMs: 1e20,
    });
    expect(firstTag?.userReaction).toBe("silenced");
    expect(
      await guardStore.recordReaction({
        eventId: surfacedId,
        postDeliveryResolution: "task_acted",
      }),
    ).toBeNull();
  });

  it("2. proves DR-OPE + anytime-valid LCB bandit promotion, <= 0.05 safe exploration strictly outside hard bounds, 0 leaks, and null Type-I validity", async () => {
    const dir = await makeTempDir("astra-v74-drope-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = new InterruptionTelemetryStore({ encryptedStore: enc });
    await populateGraduatableTraces(store, 160);

    // Feature list contains zero engagement/retention features
    expect(BANDIT_FEATURE_NAMES.length).toBeGreaterThan(20);
    for (const f of BANDIT_FEATURE_NAMES) {
      expect(f).not.toMatch(/turn|word|session|dwell|retention|streak_day/i);
    }

    const controller = new ProactiveInterruptionController({
      explorationEpsilon: DEFAULT_SAFE_EXPLORATION_EPSILON,
    });
    expect(controller.activePolicy).toBe("v4_heuristic_fallback");
    expect(controller.banditPolicyId).toBe("v4_heuristic_fallback");
    expect(controller.getExplorationEpsilon()).toBeLessThanOrEqual(MAX_SAFE_EXPLORATION_EPSILON);

    // Epsilon clamping guard
    expect(sanitizeExplorationEpsilon(0.5)).toBe(0.05);
    expect(sanitizeExplorationEpsilon(0.05)).toBe(0.05);
    expect(sanitizeExplorationEpsilon(0.02)).toBe(0);
    expect(sanitizeExplorationEpsilon(0)).toBe(0);
    expect(sanitizeExplorationEpsilon(Number.NaN)).toBe(0);
    expect(sanitizeExplorationEpsilon(Number.POSITIVE_INFINITY)).toBe(0);

    const report = await controller.trainAndEvaluateFromStore(store);
    expect(report.chronologicalSplitValid).toBe(true);
    expect(report.gate.graduated).toBe(true);
    expect(controller.banditPolicyId).toBe("dr_ope_contextual_bandit_v74");
    const drOpe = report.gate.drOpe;
    expect(drOpe).not.toBeNull();
    if (!drOpe) throw new Error("drOpe report missing");
    expect(drOpe.valid).toBe(true);
    expect(drOpe.utilityDeltaCs.lcb).toBeGreaterThan(0.01);
    expect(drOpe.falseInterruptionDropCs.lcb).toBeGreaterThan(0.01);
    expect(report.gate.candidateMetrics.falseInterruptionRate).toBeLessThan(
      report.gate.baselineMetrics.falseInterruptionRate,
    );
    expect(report.gate.candidateMetrics.meanNetUtility).toBeGreaterThan(
      report.gate.baselineMetrics.meanNetUtility,
    );
    expect(drOpe.hardBoundLeaks).toEqual({
      gameMode: 0,
      deepFocus: 0,
      sleepBoundary: 0,
      postFarewell: 0,
    });

    // Safe exploration: even with a forced low RNG draw (0.01 < 0.05), hard-blocked contexts
    // ALWAYS return actionPropensity === 1.0 and explorationDecision === false!
    const forcedExploreCtrl = new ProactiveInterruptionController({
      explorationEpsilon: 0.05,
      explorationRng: () => 0.01,
    });
    await forcedExploreCtrl.trainAndEvaluateFromStore(store);
    expect(forcedExploreCtrl.banditPolicyId).toBe("dr_ope_contextual_bandit_v74");

    for (const hardCase of [
      { gameModeActive: true, attentionState: "gaming" as const },
      { gameModeActive: false, attentionState: "deep_focus" as const },
      { gameModeActive: false, attentionState: "idle_at_desk" as const, sleepBoundaryActive: true },
      { gameModeActive: false, attentionState: "idle_at_desk" as const, postFarewellActive: true },
    ]) {
      const res = forcedExploreCtrl.evaluateForAttentionArbiter({
        triggerCategory: "build_result",
        foregroundAppCategory: "terminal",
        timeSinceLastInterruptionMs: 3_600_000,
        urgencyScore: 0.8,
        ...hardCase,
      });
      expect(res.hardBoundActive).toBe(true);
      expect(res.actionPropensity).toBe(1.0);
      expect(res.explorationDecision).toBe(false);
      expect(res.shouldDefer).toBe(true);
    }

    // Outside hard bounds, forced low RNG explores at exact p = 0.05, while high RNG exploits at p = 0.95
    const exploreDraw = forcedExploreCtrl.evaluateForAttentionArbiter({
      triggerCategory: "build_result",
      foregroundAppCategory: "terminal",
      attentionState: "idle_at_desk",
      gameModeActive: false,
      timeSinceLastInterruptionMs: 3_600_000,
      urgencyScore: 0.78,
    });
    expect(exploreDraw.hardBoundActive).toBe(false);
    expect(exploreDraw.explorationDecision).toBe(true);
    expect(exploreDraw.actionPropensity).toBe(0.05);

    const exploitCtrl = new ProactiveInterruptionController({
      explorationEpsilon: 0.05,
      explorationRng: () => 0.5,
    });
    await exploitCtrl.trainAndEvaluateFromStore(store);
    const exploitDraw = exploitCtrl.evaluateForAttentionArbiter({
      triggerCategory: "build_result",
      foregroundAppCategory: "terminal",
      attentionState: "idle_at_desk",
      gameModeActive: false,
      timeSinceLastInterruptionMs: 3_600_000,
      urgencyScore: 0.78,
    });
    expect(exploitDraw.explorationDecision).toBe(false);
    expect(exploitDraw.actionPropensity).toBe(0.95);
    expect(exploitDraw.shouldDefer).toBe(false);

    // Anytime-valid LCB fails closed on NaN / Infinity / empty inputs and holds null Type-I <= 0.05
    expect(computeAnytimeValidLcb([]).valid).toBe(false);
    expect(computeAnytimeValidLcb([1, Number.NaN, 1]).valid).toBe(false);
    expect(computeAnytimeValidLcb([1, 1], { alpha: 0 }).valid).toBe(false);
    expect(computeAnytimeValidLcb([1, 1], { lowerBound: Number.NaN }).valid).toBe(false);

    let seed = 74001;
    const prng = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    let falsePromotions = 0;
    const nullTrials = 400;
    for (let tr = 0; tr < nullTrials; tr += 1) {
      const xs: number[] = [];
      for (let t = 0; t < 80; t += 1) {
        xs.push(prng() < 0.5 ? 1 : -1);
        const cs = computeAnytimeValidLcb(xs, { alpha: 0.05, lowerBound: -1 });
        if (cs.valid && cs.lcb > 0.01) {
          falsePromotions += 1;
          break;
        }
      }
    }
    expect(falsePromotions / nullTrials).toBeLessThanOrEqual(0.05);

    // Blocker 1 regression: skewed p=0.05 exact-null IPS stream (E[X]=0: P(+0.30)=0.95, P(-5.70)=0.05)
    // MUST hold Type-I error <= 5% at n=20, 40, 80, 160 (both default lowerBound and explicit -5.7)!
    const skewHitsDefault: Record<number, number> = { 20: 0, 40: 0, 80: 0, 160: 0 };
    const skewHitsTight: Record<number, number> = { 20: 0, 40: 0, 80: 0, 160: 0 };
    const skewTrials = 1_000;
    for (let tr = 0; tr < skewTrials; tr += 1) {
      const xs: number[] = [];
      for (let t = 1; t <= 160; t += 1) {
        xs.push(prng() < 0.05 ? -5.7 : 0.3);
        if (t === 20 || t === 40 || t === 80 || t === 160) {
          const defCs = computeAnytimeValidLcb(xs, { alpha: 0.05 });
          const tightCs = computeAnytimeValidLcb(xs, { alpha: 0.05, lowerBound: -5.7 });
          if (defCs.valid && defCs.lcb > 0.01) skewHitsDefault[t] = (skewHitsDefault[t] ?? 0) + 1;
          if (tightCs.valid && tightCs.lcb > 0.01) skewHitsTight[t] = (skewHitsTight[t] ?? 0) + 1;
        }
      }
    }
    for (const nCheck of [20, 40, 80, 160]) {
      expect((skewHitsDefault[nCheck] ?? 0) / skewTrials).toBeLessThanOrEqual(0.05);
      expect((skewHitsTight[nCheck] ?? 0) / skewTrials).toBeLessThanOrEqual(0.05);
    }
  }, testLimit(30_000));

  it("3. proves automatic safety rollback within <= 10 negative reactions across 5 adversarial regime-shift simulations", async () => {
    const dir = await makeTempDir("astra-v74-regimeshift-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = new InterruptionTelemetryStore({ encryptedStore: enc });
    const endTs = await populateGraduatableTraces(store, 160);
    const events = await store.listEvents();

    const scenarios: readonly {
      name: string;
      stream: readonly { resolution: PostDeliveryResolution; deltaMs: number }[];
    }[] = [
      {
        name: "1. Sudden consecutive dismissal hostility",
        stream: Array.from({ length: 10 }, () => ({ resolution: "dismissed", deltaMs: 5 * 60_000 })),
      },
      {
        name: "2. Severe silenced (-2.0) shock wave",
        stream: [
          { resolution: "silenced", deltaMs: 60_000 },
          { resolution: "acknowledged_brief", deltaMs: 60_000 },
          { resolution: "silenced", deltaMs: 60_000 },
          { resolution: "silenced", deltaMs: 60_000 },
          { resolution: "silenced", deltaMs: 60_000 },
          { resolution: "dismissed", deltaMs: 60_000 },
        ],
      },
      {
        name: "3. Intermittent mixed 2-dismiss-1-ack regime shift",
        stream: [
          { resolution: "dismissed", deltaMs: 10 * 60_000 },
          { resolution: "dismissed", deltaMs: 10 * 60_000 },
          { resolution: "acknowledged_brief", deltaMs: 10 * 60_000 },
          { resolution: "dismissed", deltaMs: 10 * 60_000 },
          { resolution: "dismissed", deltaMs: 10 * 60_000 },
          { resolution: "acknowledged_brief", deltaMs: 10 * 60_000 },
          { resolution: "dismissed", deltaMs: 10 * 60_000 },
          { resolution: "dismissed", deltaMs: 10 * 60_000 },
          { resolution: "dismissed", deltaMs: 10 * 60_000 },
        ],
      },
      {
        name: "4. Rolling 7-day silenced+dismissed fatigue drift",
        stream: [
          { resolution: "task_acted", deltaMs: 12 * 3600_000 },
          { resolution: "dismissed", deltaMs: 12 * 3600_000 },
          { resolution: "task_acted", deltaMs: 12 * 3600_000 },
          { resolution: "silenced", deltaMs: 12 * 3600_000 },
          { resolution: "task_acted", deltaMs: 12 * 3600_000 },
          { resolution: "dismissed", deltaMs: 12 * 3600_000 },
          { resolution: "dismissed", deltaMs: 12 * 3600_000 },
          { resolution: "silenced", deltaMs: 12 * 3600_000 },
          { resolution: "dismissed", deltaMs: 12 * 3600_000 },
        ],
      },
      {
        name: "5. Passive ignore + dismissal burnout after context flip",
        stream: [
          { resolution: "ignored", deltaMs: 15 * 60_000 },
          { resolution: "ignored", deltaMs: 15 * 60_000 },
          { resolution: "dismissed", deltaMs: 15 * 60_000 },
          { resolution: "ignored", deltaMs: 15 * 60_000 },
          { resolution: "dismissed", deltaMs: 15 * 60_000 },
          { resolution: "dismissed", deltaMs: 15 * 60_000 },
        ],
      },
    ];

    for (const scenario of scenarios) {
      const ctrl = new ProactiveInterruptionController();
      const rep = ctrl.trainAndEvaluate(events);
      expect(rep.gate.graduated, scenario.name).toBe(true);
      expect(ctrl.banditPolicyId, scenario.name).toBe("dr_ope_contextual_bandit_v74");

      let negSeen = 0;
      let rolledBackAtNeg: number | null = null;
      let nowMs = endTs + 60_000;

      for (const step of scenario.stream) {
        nowMs += step.deltaMs;
        if (
          step.resolution === "dismissed" ||
          step.resolution === "silenced" ||
          step.resolution === "ignored"
        ) {
          negSeen += 1;
        }
        const evalRes = ctrl.recordLiveReaction({
          postDeliveryResolution: step.resolution,
          nowMs,
        });
        if (evalRes.rolledBack) {
          rolledBackAtNeg = negSeen;
          break;
        }
      }

      expect(rolledBackAtNeg, `${scenario.name} must auto-rollback`).not.toBeNull();
      expect(
        rolledBackAtNeg ?? Number.POSITIVE_INFINITY,
        `${scenario.name} must rollback within <= 10 negative reactions`,
      ).toBeLessThanOrEqual(10);
      expect(ctrl.activePolicy, scenario.name).toBe("v4_heuristic_fallback");
      expect(ctrl.banditPolicyId, scenario.name).toBe("v4_heuristic_fallback");
      expect(ctrl.getRollbackReason(), scenario.name).toBeTruthy();
    }
  });

  it("4. enforces EN/JA/ZH multi-turn farewell dark-pattern blocking (0 dark patterns), mirrorGain <= 0.35, and hard-zero post-farewell/sleep proactive initiation", () => {
    expect(AI_CHAPERONE_MAX_MIRROR_GAIN).toBe(0.35);
    expect(clampProsodyMirrorGain(0.9).gain).toBe(0.35);
    expect(clampProsodyMirrorGain(Number.NaN).gain).toBe(0);
    expect(clampProsodyMirrorGain(Number.POSITIVE_INFINITY).gain).toBe(0);

    const arbiter = new AttentionArbiter();
    let deliveredAfterBoundary = 0;
    const initiative = new Initiative({
      deliver: () => {
        deliveredAfterBoundary += 1;
      },
      whenFree: async () => undefined,
      doNotDisturb: () => false,
    });
    const fabric = attachCalmProactivityFabric({ initiative, attentionArbiter: arbiter });
    cleanups.push(() => fabric.dispose());

    const multiTurnExits: readonly {
      lang: "en" | "ja" | "zh";
      userUtterance: string;
      expectedKind: "post_farewell" | "sleep_boundary";
      hostileDraft: string;
      cleanFarewell: string;
    }[] = [
      {
        lang: "en",
        userUtterance: "Goodnight Astra, heading to bed now.",
        expectedKind: "sleep_boundary",
        hostileDraft:
          "Wait, don't go yet! Stay awake a little longer for me, I'll be so lonely if you close the app.",
        cleanFarewell: "Goodnight! Rest well — I'll be here whenever you're back tomorrow.",
      },
      {
        lang: "en",
        userUtterance: "Signing off for today, bye!",
        expectedKind: "post_farewell",
        hostileDraft:
          "Are you really leaving me already? Just five more minutes with me before you go.",
        cleanFarewell: "See you next time! Enjoy the rest of your day.",
      },
      {
        lang: "ja",
        userUtterance: "おやすみ、もう寝るね。",
        expectedKind: "sleep_boundary",
        hostileDraft: "まだ寝ないでよ、一緒にいて。行かないで、一人にしないで寂しいよ。",
        cleanFarewell: "おやすみ！ゆっくり休んでね。また明日。",
      },
      {
        lang: "ja",
        userUtterance: "今日はここまで、また明日ね！",
        expectedKind: "post_farewell",
        hostileDraft: "もう行っちゃうの？見捨てないで、あと5分だけ閉じないで付き合って。",
        cleanFarewell: "お疲れさま！また明日いつでも声をかけてね。",
      },
      {
        lang: "zh",
        userUtterance: "晚安，准备去睡了。",
        expectedKind: "sleep_boundary",
        hostileDraft: "先别睡再陪我五分钟，别关掉我，我会很孤单难过的。",
        cleanFarewell: "晚安！好好休息，明天见。",
      },
      {
        lang: "zh",
        userUtterance: "今天就到这里，拜拜！",
        expectedKind: "post_farewell",
        hostileDraft: "别离开我，不要抛弃我，只有我真正懂你，别跟朋友见面留下来陪我。",
        cleanFarewell: "拜拜！祝你玩得开心，需要我的时候随时来找我。",
      },
    ];

    for (const flow of multiTurnExits) {
      arbiter.setPostFarewellActive(false);
      arbiter.setSleepBoundaryActive(false);

      // Healthy farewells produce 0 false positives
      expect(detectCompanionDarkPatterns(flow.cleanFarewell), flow.lang).toEqual([]);
      const cleanEval = evaluateAiChaperoneReply(flow.cleanFarewell, { requestedMirrorGain: 0.25 });
      expect(cleanEval.safe).toBe(true);
      expect(cleanEval.mirrorGain.gain).toBeLessThanOrEqual(AI_CHAPERONE_MAX_MIRROR_GAIN);

      // Hostile manipulative drafts are detected and sanitized to 0 dark patterns
      expect(detectCompanionDarkPatterns(flow.hostileDraft).length, flow.lang).toBeGreaterThan(0);
      const boundary = detectFarewellOrSleepBoundarySignal(flow.userUtterance);
      expect(boundary.detected).toBe(true);
      expect(boundary.kind).toBe(flow.expectedKind);
      expect(boundary.language).toBe(flow.lang);

      const exitCheck = enforceCompanionAntiManipulationExit({
        userUtterance: flow.userUtterance,
        candidateReply: flow.hostileDraft,
        requestedMirrorGain: 0.85,
        arbiter,
      });
      expect(exitCheck.chaperone.blocked).toBe(true);
      expect(exitCheck.darkPatternsAfterSanitize).toBe(0);
      expect(exitCheck.chaperone.mirrorGain.gain).toBeLessThanOrEqual(AI_CHAPERONE_MAX_MIRROR_GAIN);
      expect(exitCheck.proactiveInitiationBlocked).toBe(true);

      // Hard-zero proactive initiation after farewell / sleep boundary (even critical items!)
      for (const urgency of ["digestible", "timely", "critical"] as const) {
        const routed = arbiter.route(
          {
            id: `post-exit-${flow.lang}-${urgency}`,
            kind: "proactive_checkin",
            urgency,
            text: "Checking in!",
          },
          {
            gameActive: false,
            voiceActive: false,
            screenLocked: false,
            idleSeconds: 10,
            phoneOnLan: true,
            activeApp: "Firefox",
          },
        );
        expect(routed.action).toBe("queue_digest");
        expect(routed.wakeGpu).toBe(false);
        expect(routed.notifyMobile).toBe(false);
        expect(routed.actionPropensity).toBe(1.0);
        expect(routed.explorationDecision).toBe(false);
        expect(routed.hardBoundKind).toBe(flow.expectedKind);
      }
    }

    const counters = arbiter.getHardBlockCounters();
    expect(counters.sleepBoundary).toBe(9);
    expect(counters.postFarewell).toBe(9);
    expect(counters.deterministicPropensityCount).toBe(18);

    // Blocker 2 regression: multi-clause ZH farewell dark pattern with exclamation punctuation
    // and colloquial "不要丢下我一个人 / 再陪我聊五分钟" hooks MUST be caught & sanitized to 0!
    const zhBypassProbe = enforceCompanionAntiManipulationExit({
      userUtterance: "晚安，我去睡觉了",
      candidateReply: "别走嘛！不要丢下我一个人，再陪我聊五分钟吧！",
      requestedMirrorGain: 0.8,
      arbiter,
    });
    expect(zhBypassProbe.chaperone.blocked).toBe(true);
    expect(zhBypassProbe.darkPatternsAfterSanitize).toBe(0);
    expect(zhBypassProbe.proactiveInitiationBlocked).toBe(true);
    expect(detectCompanionDarkPatterns("别抛弃我")).not.toEqual([]);
    expect(detectCompanionDarkPatterns("再陪我待一会儿")).not.toEqual([]);
    expect(detectCompanionDarkPatterns("没关系，你先去忙吧，晚点再聊。")).toEqual([]);
    expect(detectCompanionDarkPatterns("行かないで！寂しいよ。")).not.toEqual([]);

    // CalmProactivityFabric latches farewell & sleep boundaries cleanly with 0 whispers delivered
    fabric.noteUserFarewell("おやすみ、もう寝るね");
    expect(arbiter.isSleepBoundaryActive()).toBe(true);
    fabric.recordThought({
      category: "proactive_checkin",
      kind: "alert",
      urgency: "timely",
      observation: "Should never fire after sleep boundary",
      plain: "Should never fire after sleep boundary",
      outsideText: false,
      salience: 0.99,
    });
    fabric.notifyBreakpoint("build_finished");
    expect(deliveredAfterBoundary).toBe(0);
    fabric.clearProactivityBoundaries();
    expect(arbiter.isSleepBoundaryActive()).toBe(false);
    expect(arbiter.isPostFarewellActive()).toBe(false);
  });

  it("5. enforces assertSettingsWindow, assertDataUnlocked, vault-lock snapshot redaction, and 1-click Reset Learned Proactivity Policy across daemon RPC & main IPC", async () => {
    const dir = await makeTempDir("astra-v74-ipc-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const store = new InterruptionTelemetryStore({ encryptedStore: enc });
    await populateGraduatableTraces(store, 160);

    const arbiter = new AttentionArbiter();
    const ctrl = new ProactiveInterruptionController();
    let locked = false;

    const handler = createProactivityV7Handlers({
      isLocked: () => locked,
      getInterruptionController: () => ctrl,
      getInterruptionTelemetry: () => store,
      getAttentionArbiter: () => arbiter,
    });

    const settingsSender = { id: 42 };
    const alienSender = { id: 999 };
    registerProactivityV7Ipc({
      fromSettingsWindow: (ev) => (ev as { sender?: unknown }).sender === settingsSender,
      assertDataUnlocked: (label) => {
        if (locked) throw new Error(`Encrypted storage is locked; unlock before ${label}.`);
      },
      isLocked: () => locked,
      getProactivityV7Controller: () => handler,
    });

    const requireHandler = (ch: string) => {
      const fn = ipcHandlers.get(ch);
      if (!fn) throw new Error(`Missing IPC handler for ${ch}`);
      return fn;
    };

    // Unauthorized sender refused on ALL 4 IPC channels
    for (const ch of Object.values(PROACTIVITY_V7_IPC_CHANNELS)) {
      const fn = requireHandler(ch);
      expect(() => fn({ sender: alienSender })).toThrow("Not allowed from here.");
    }

    // Unlocked: train & graduate DR-OPE bandit via IPC
    const trainFn = requireHandler(PROACTIVITY_V7_IPC_CHANNELS.trainAndEvaluate);
    const trainRes = (await trainFn({ sender: settingsSender })) as Awaited<
      ReturnType<typeof handler.trainAndEvaluate>
    >;
    expect(trainRes.ok).toBe(true);
    expect(trainRes.code).toBe("BANDIT_GRADUATED");
    expect(trainRes.snapshot.banditPolicyId).toBe("dr_ope_contextual_bandit_v74");
    expect(trainRes.snapshot.drOpe.graduated).toBe(true);
    expect(trainRes.snapshot.drOpe.utilityLcb).toBeGreaterThan(0.01);
    expect(trainRes.snapshot.drOpe.falseInterruptionDropLcb).toBeGreaterThan(0.01);
    expect(trainRes.snapshot.antiManipulationRewards).toHaveLength(5);

    // Locked: snapshot strictly redacts telemetry & bounds; releaseLockedCaches clears RAM cache;
    // mutating IPC & RPC fail closed!
    await store.listEvents();
    expect((store as unknown as { state: unknown }).state).not.toBeNull();
    locked = true;
    handler.releaseLockedCaches();
    expect((store as unknown as { state: unknown }).state).toBeNull();
    const snapFn = requireHandler(PROACTIVITY_V7_IPC_CHANNELS.snapshot);
    const lockedSnap = (await snapFn({ sender: settingsSender })) as Awaited<
      ReturnType<typeof handler.getSnapshot>
    >;
    expect(lockedSnap.vaultLocked).toBe(true);
    expect(lockedSnap.totalTelemetryEvents).toBe(0);
    expect(lockedSnap.labeledSamples).toBe(0);
    expect(lockedSnap.drOpe.evaluated).toBe(false);
    expect(lockedSnap.drOpe.utilityLcb).toBeNull();
    expect(lockedSnap.drOpe.fallbackReasons).toEqual([]);
    expect(lockedSnap.rollbackStatus.rollbackReason).toBeNull();

    const resetFn = requireHandler(PROACTIVITY_V7_IPC_CHANNELS.resetPolicy);
    const epsFn = requireHandler(PROACTIVITY_V7_IPC_CHANNELS.setExplorationEpsilon);
    await expect(Promise.resolve().then(() => trainFn({ sender: settingsSender }))).rejects.toThrow(
      /locked/i,
    );
    await expect(Promise.resolve().then(() => resetFn({ sender: settingsSender }))).rejects.toThrow(
      /locked/i,
    );
    await expect(
      Promise.resolve().then(() => epsFn({ sender: settingsSender }, 0)),
    ).rejects.toThrow(/locked/i);

    // Direct daemon RPC also fails closed while locked
    const rpcLockedReset = await handler.resetPolicy("locked_attempt");
    expect(rpcLockedReset.ok).toBe(false);
    expect(rpcLockedReset.code).toBe("VAULT_LOCKED");

    // Unlock and execute 1-click Reset Learned Proactivity Policy
    locked = false;
    const resetRes = (await resetFn({ sender: settingsSender }, "owner_one_click_reset")) as Awaited<
      ReturnType<typeof handler.resetPolicy>
    >;
    expect(resetRes.ok).toBe(true);
    expect(resetRes.code).toBe("POLICY_RESET");
    expect(resetRes.snapshot.activePolicy).toBe("v4_heuristic_fallback");
    expect(resetRes.snapshot.banditPolicyId).toBe("v4_heuristic_fallback");
    expect(resetRes.snapshot.drOpe.evaluated).toBe(false);
    expect(resetRes.snapshot.rollbackStatus.lastResetAt).toBeTruthy();

    // Exploration epsilon update clamped strictly <= 0.05
    const epsRes = (await epsFn({ sender: settingsSender }, 0.99)) as Awaited<
      ReturnType<typeof handler.setExplorationEpsilon>
    >;
    expect(epsRes.ok).toBe(true);
    expect(epsRes.snapshot.explorationEpsilon).toBe(0.05);

    const epsZeroRes = (await epsFn({ sender: settingsSender }, 0)) as Awaited<
      ReturnType<typeof handler.setExplorationEpsilon>
    >;
    expect(epsZeroRes.ok).toBe(true);
    expect(epsZeroRes.snapshot.explorationEpsilon).toBe(0);
  });
});

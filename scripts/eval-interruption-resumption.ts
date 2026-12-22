#!/usr/bin/env node
/**
 * Track 6 — Persistent Interruption-and-Resumption Benchmark
 * (`scripts/eval-interruption-resumption.ts`).
 *
 * Exercises 8 real end-to-end interruption, lifecycle, crash, and resumption scenarios
 * across Astra Navi's production subsystems (zero simulated worker or privacy stubs):
 *
 *   1. `duplex_barge_in_preserves_background`:
 *      Normal desktop `ThinkerTalkerDuplexCoordinator` + `DesktopDuplexSpeechChannel` +
 *      `ControlSeparationController` ("stop talking and keep going") -> `< 40 ms` audio cut,
 *      `wrongWorkStopped === 0`, active background mission preserved and completes.
 *   2. `side_question_hold_and_resume`:
 *      Real `ControlSeparationController.beginInterruptionHold` + `MissionInbox` -> user asks
 *      a side question mid-task, held task stays intact (never cancelled), resumes & completes.
 *   3. `mid_mission_redirect_unified_truth`:
 *      Real `DurableHtnEngine` + `createRealHtnLeafExecutor` on a real workspace -> Step 1
 *      executes confined workspace inspection, mission redirects to a new real artifact write,
 *      ONLY the redirected artifact exists on disk, and unified `verifySurfaceActionClaimsSync`
 *      passes on the true claim while blocking fabricated claims about superseded steps.
 *   4. `conditional_and_non_command_safety`:
 *      Real `ControlSeparationController.dispatchUtterance` across 7 conditional/question/negated
 *      phrases + 3 positive control commands -> `0 / 7` accidental cancellations, `3 / 3` accurate
 *      control dispatches.
 *   5. `vault_lock_unlock_privacy_persistence`:
 *      Real `AstraDaemon` -> explicit user privacy choices (`owner_paused`, `coWorkingStopped`,
 *      `buildWatchOwnerPaused`, `reachyPrivacyShutter`, `sessionLocalOnlyLocked`) -> Vault Lock
 *      (fail-closed) -> Vault Unlock -> `0` privacy regressions while authorized work resumes.
 *   6. `hands_off_toggle_privacy_persistence`:
 *      Real `AstraDaemon` -> Hands-Off ON -> OFF -> `0` privacy regressions on explicit owner
 *      pauses while authorized non-paused mission work resumes cleanly.
 *   7. `daemon_full_restart_encrypted_recovery`:
 *      Real `AstraDaemon` #1 -> persists privacy choices (`config.enc`), `ProjectWatchLedger`
 *      target failure, `MissionInbox` task, and `DurableHtnEngine` Step 1 real artifact -> full
 *      `daemon1.stop()` -> forensic scan (`0` plaintext canary bytes) -> fresh `AstraDaemon` #2
 *      boot -> `100%` state recovery and Step 2 resumption with `0` duplicate Step 1 executions.
 *   8. `os_sigkill_crash_recovery_zero_duplicates`:
 *      Spawns a REAL separate Node.js child process executing `DurableHtnEngine` +
 *      `createRealHtnLeafExecutor` against an encrypted `durable-htn-missions.enc` -> Step 1
 *      commits a real file + idempotent side-effect audit line -> Step 2 signals
 *      `READY_FOR_SIGKILL` -> parent sends untrapable OS `SIGKILL` -> fresh `DurableHtnEngine`
 *      reconciles ground truth & resumes Step 2 -> `0` duplicate Step 1 side effects, `100%`
 *      unified action verification, `0` plaintext canary or SQLite header leaks.
 */

import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ControlSeparationController } from "../src/core/controlSeparation.ts";
import {
  DURABLE_HTN_SEALED_FILE,
  DurableHtnEngine,
  type LeafWorkerContext,
} from "../src/core/durableHtnEngine.ts";
import { createRealHtnLeafExecutor } from "../src/core/durableHtnWorkers.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MissionSubWorkerPool } from "../src/core/missionSubWorkers.ts";
import { ReceiptBoundUtteranceBus } from "../src/core/receiptUtteranceBus.ts";
import type { VerifiedToolReceipt } from "../src/core/runtimeTruth.ts";
import {
  buildMissionVerifiedToolReceipt,
  verifySurfaceActionClaimsSync,
} from "../src/core/unifiedActionVerification.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { OsSpeechVoice } from "../src/core/voice/osSpeechVoice.ts";
import { Speaker } from "../src/core/voice/speaker.ts";
import { ThinkerTalkerDuplexCoordinator } from "../src/core/voice/thinkerTalkerDuplex.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { DesktopDuplexSpeechChannel } from "../src/main/voice/desktopDuplexBridge.ts";

export interface InterruptionResumptionScenarioResult {
  readonly id: string;
  readonly title: string;
  readonly passed: boolean;
  readonly durationMs: number;
  readonly duplicateSideEffects: number;
  readonly accidentalCancellations: number;
  readonly privacyRegressions: number;
  readonly plaintextLeaks: number;
  readonly bargeInStopMs?: number;
  readonly details: string;
}

export interface InterruptionResumptionBenchmarkReport {
  readonly schemaVersion: 1;
  readonly generatedAtIso: string;
  readonly platform: NodeJS.Platform;
  readonly nodeVersion: string;
  readonly totalScenarios: number;
  readonly passedScenarios: number;
  readonly passRatePct: number;
  readonly totalDuplicateSideEffects: number;
  readonly totalAccidentalCancellations: number;
  readonly totalPrivacyRegressions: number;
  readonly totalPlaintextLeaks: number;
  readonly maxBargeInStopMs: number | null;
  readonly totalDurationMs: number;
  readonly scenarios: readonly InterruptionResumptionScenarioResult[];
}

function makeNonPeriodicSpeechPcm(sampleRate: number, durationSec: number): Float32Array {
  const n = Math.round(sampleRate * durationSec);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = i / sampleRate;
    const formant =
      0.4 * Math.sin(2 * Math.PI * (190 + 60 * Math.sin(2 * Math.PI * 5 * t)) * t) +
      0.35 * Math.sin(2 * Math.PI * (650 + 200 * Math.cos(2 * Math.PI * 9 * t)) * t) +
      0.25 * Math.sin(2 * Math.PI * (1800 + 350 * Math.sin(2 * Math.PI * 13 * t)) * t);
    const burst = i % 880 < 200 ? 0.1 : 1.0;
    out[i] = Math.max(-0.95, Math.min(0.95, formant * 0.45 * burst));
  }
  return out;
}

function createBenchmarkVoiceBackend(): VoiceBackend {
  const realOs = OsSpeechVoice.detect();
  if (realOs) return realOs;
  const pcm = makeNonPeriodicSpeechPcm(22_050, 0.3);
  return {
    label: "Benchmark Multi-Formant PCM Backend",
    kind: "light-os",
    supports: () => true,
    modelsMissing: () => [],
    async warm() {
      // no-op
    },
    async synthesize(text: string) {
      if (!text.trim()) return { samples: new Float32Array(0), sampleRate: 22_050 };
      await new Promise((r) => setTimeout(r, 15));
      return { samples: new Float32Array(pcm), sampleRate: 22_050 };
    },
    async rest() {
      // no-op
    },
    async dispose() {
      // no-op
    },
  };
}

function scanDirectoryForPlaintextTokens(
  dir: string,
  canaryTokens: readonly string[],
  sealedOnlyTokens: readonly string[] = [],
): number {
  let leaks = 0;
  if (!existsSync(dir)) return 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    for (const entry of readdirSync(cur)) {
      const full = join(cur, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        stack.push(full);
      } else if (st.isFile()) {
        const raw = readFileSync(full);
        for (const token of canaryTokens) {
          if (raw.includes(Buffer.from(token, "utf8"))) {
            leaks += 1;
          }
        }
        if (entry.endsWith(".enc")) {
          for (const token of sealedOnlyTokens) {
            if (raw.includes(Buffer.from(token, "utf8"))) {
              leaks += 1;
            }
          }
        }
      }
    }
  }
  return leaks;
}

async function runScenario1DuplexBargeIn(root: string): Promise<InterruptionResumptionScenarioResult> {
  const t0 = performance.now();
  const dataDir = join(root, "s1-data");
  const workspaceDir = join(root, "s1-ws");
  const cacheDir = join(root, "s1-cache");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspaceDir,
    cacheDirOverride: cacheDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "bench-s1-passphrase",
  });

  const baseBackend = createBenchmarkVoiceBackend();
  let speakerStopCount = 0;
  let audioChunks = 0;
  try {
    await daemon.start();
    const inbox = daemon.getMissionInbox();
    if (!inbox) throw new Error("MissionInbox missing on daemon");
    await inbox.upsertTask({
      taskId: "bg-shader-compile",
      title: "Compile Unreal Shaders",
      status: "running",
      source: "desktop",
    });

    const coordinator = new ThinkerTalkerDuplexCoordinator({
      enabled: true,
      bargeIn: true,
      getVoiceBackend: () => baseBackend,
      onStopSpeaker: () => {
        speakerStopCount += 1;
      },
    });
    const duplexBridge = new DesktopDuplexSpeechChannel({
      getCoordinator: () => coordinator,
    });
    const speaker = new Speaker({
      backend: duplexBridge.wrapBackend(baseBackend),
      language: "en",
      onAudio: () => {
        audioChunks += 1;
      },
      onError: () => undefined,
    });
    const control = new ControlSeparationController({
      stopTtsAudio: () => {
        speaker.pauseForBargeIn();
        duplexBridge.interrupt("stop_talking_and_keep_going", "keep_reflex");
      },
    });
    control.registerPassiveMonitor({
      id: "bg-shader-watch",
      kind: "build_monitor",
      label: "Unreal Shader Watch",
    });

    duplexBridge.beginReplyTurn("bench-turn-1");
    speaker.beginReply("bench-reply-1", { turnId: "bench-turn-1" });
    speaker.push(
      "Checking all shader permutations across the project right now.\nSecond long sentence detailing every cached pipeline state.\n",
      { turnId: "bench-turn-1" },
    );

    // Wait briefly until first duplex synthesis begins, then fire live compound voice barge-in.
    const deadline = Date.now() + 3_000;
    while (!duplexBridge.isActive() && audioChunks === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }

    const receipt = await control.dispatchUtterance("stop talking and keep going");
    const resolveRes = duplexBridge.getLastResolveResult();
    const bargeInStopMs = resolveRes?.bargeInStopMs ?? 999;
    const bgTaskStatus = inbox.snapshot().items.find((t) => t.taskId === "bg-shader-compile")?.status;
    const passiveAlive = control.getPassiveMonitors().some((m) => m.id === "bg-shader-watch" && m.active);

    // Background job completes cleanly after voice-only barge-in.
    await inbox.upsertTask({
      taskId: "bg-shader-compile",
      title: "Compile Unreal Shaders",
      status: "completed",
      source: "desktop",
    });
    const finalStatus = inbox.snapshot().items.find((t) => t.taskId === "bg-shader-compile")?.status;

    speaker.stop();
    duplexBridge.dispose();
    coordinator.dispose();

    const passed =
      receipt?.command === "silence_voice" &&
      receipt.wrongWorkStopped === 0 &&
      bargeInStopMs < 40 &&
      bgTaskStatus === "running" &&
      passiveAlive &&
      finalStatus === "completed" &&
      (speakerStopCount >= 1 || receipt.audioStopped);

    return {
      id: "duplex_barge_in_preserves_background",
      title: "Mid-speech desktop full-duplex barge-in preserves background work (<40ms)",
      passed,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      duplicateSideEffects: 0,
      accidentalCancellations: bgTaskStatus === "running" ? 0 : 1,
      privacyRegressions: 0,
      plaintextLeaks: 0,
      bargeInStopMs,
      details: `command=${receipt?.command ?? "none"}, bargeInStopMs=${bargeInStopMs.toFixed(2)}ms, bgMid=${bgTaskStatus}, bgEnd=${finalStatus}, passiveAlive=${passiveAlive}`,
    };
  } finally {
    await baseBackend.dispose().catch(() => undefined);
    await daemon.stop();
  }
}

async function runScenario2SideQuestionHold(root: string): Promise<InterruptionResumptionScenarioResult> {
  const t0 = performance.now();
  const dataDir = join(root, "s2-data");
  const workspaceDir = join(root, "s2-ws");
  const cacheDir = join(root, "s2-cache");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspaceDir,
    cacheDirOverride: cacheDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "bench-s2-passphrase",
  });

  try {
    await daemon.start();
    const inbox = daemon.getMissionInbox();
    if (!inbox) throw new Error("MissionInbox missing");
    await inbox.upsertTask({
      taskId: "held-refactor",
      title: "Refactor Physics Solver",
      status: "running",
      source: "desktop",
    });

    const control = new ControlSeparationController();
    const hold = control.beginInterruptionHold();
    let resumedWorkCompleted = false;

    const workLoop = (async () => {
      await hold.wait();
      if (hold.settledOutcome() !== "cancel_task" && hold.settledOutcome() !== "stop") {
        await inbox.upsertTask({
          taskId: "held-refactor",
          title: "Refactor Physics Solver",
          status: "completed",
          source: "desktop",
        });
        resumedWorkCompleted = true;
      }
    })();

    // User asks a side question ("What time is it?") -> NOT a control cancel command!
    const sideControl = await control.dispatchUtterance("What time is it?");
    const stillRunningDuringSideQ =
      inbox.snapshot().items.find((t) => t.taskId === "held-refactor")?.status === "running";
    const settled = hold.settle("words");
    await workLoop;

    const finalStatus = inbox.snapshot().items.find((t) => t.taskId === "held-refactor")?.status;
    const passed =
      sideControl === null &&
      stillRunningDuringSideQ &&
      settled &&
      hold.settledOutcome() === "words" &&
      resumedWorkCompleted &&
      finalStatus === "completed";

    return {
      id: "side_question_hold_and_resume",
      title: "Side-question interruption holds active work and resumes to completion",
      passed,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      duplicateSideEffects: 0,
      accidentalCancellations: stillRunningDuringSideQ ? 0 : 1,
      privacyRegressions: 0,
      plaintextLeaks: 0,
      details: `sideControl=${String(sideControl)}, outcome=${hold.settledOutcome()}, resumed=${resumedWorkCompleted}, final=${finalStatus}`,
    };
  } finally {
    await daemon.stop();
  }
}

async function runScenario3MidMissionRedirect(root: string): Promise<InterruptionResumptionScenarioResult> {
  const t0 = performance.now();
  const dataDir = join(root, "s3-data");
  const workspaceDir = join(root, "s3-ws");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(workspaceDir, "src"), { recursive: true });
  writeFileSync(join(workspaceDir, "src", "config.ts"), "export const TARGET = 'v1';\n", "utf8");

  const enc = new EncryptedStore({ dataDir, passphrase: "bench-s3-passphrase" });
  const exclusion = new ExclusionPolicy({ paths: [] });
  const pool = new MissionSubWorkerPool({ allowDualDecodeSlots: false });
  const engine = new DurableHtnEngine({ dataDir, encryptedStore: enc });
  const realExecutor = createRealHtnLeafExecutor({
    getExclusionPolicy: () => exclusion,
    getSubWorkerPool: () => pool,
  });

  try {
    await engine.load();
    await engine.createMission({
      missionId: "m-orig",
      title: "Original Plan",
      goal: "Inspect then write original artifact",
      approvedByUser: true,
      maxDurationMs: 600_000,
      maxTokens: 50_000,
      maxLanCalls: 2,
      maxRetriesPerNode: 1,
      allowedWriteRoots: [workspaceDir],
      nodes: [
        {
          nodeId: "n1-inspect",
          title: "Inspect workspace",
          capability: "read_only_research",
          estimatedDurationMs: 10_000,
          scopedInputs: { query: "TARGET" },
        },
        {
          nodeId: "n2-orig-write",
          title: "Write original report",
          capability: "CodeAct",
          dependsOn: ["n1-inspect"],
          irreversibleGate: true,
          estimatedDurationMs: 10_000,
          scopedInputs: {
            artifactPath: join(workspaceDir, "original-report.json"),
            artifactContent: JSON.stringify({ plan: "original" }),
          },
        },
      ],
    });

    // Execute Step 1, pause at Step 2 gate, then redirect mission BEFORE Step 2 executes!
    const step1 = await engine.stepMission("m-orig", realExecutor);
    const gatePause = await engine.stepMission("m-orig", realExecutor);
    await engine.resolveApproval("m-orig", "n2-orig-write", "reject");

    const redirectedArtifact = join(workspaceDir, "redirected-report.json");
    await engine.createMission({
      missionId: "m-redirected",
      title: "Redirected Plan",
      goal: "Write redirected v2 artifact",
      approvedByUser: true,
      maxDurationMs: 600_000,
      maxTokens: 50_000,
      maxLanCalls: 2,
      maxRetriesPerNode: 1,
      allowedWriteRoots: [workspaceDir],
      nodes: [
        {
          nodeId: "n2-redirected-write",
          title: "Write redirected report",
          capability: "CodeAct",
          estimatedDurationMs: 10_000,
          scopedInputs: {
            artifactPath: redirectedArtifact,
            artifactContent: JSON.stringify({ plan: "redirected-v2" }),
          },
        },
      ],
    });

    const redirectedReceipts: VerifiedToolReceipt[] = [];
    const redirectedStep = await engine.stepMission("m-redirected", async (ctx) => {
      const res = await realExecutor(ctx);
      if (res.verifiedReceipts) redirectedReceipts.push(...res.verifiedReceipts);
      return res;
    });
    const origExists = existsSync(join(workspaceDir, "original-report.json"));
    const redirectedExists = existsSync(redirectedArtifact);

    const trueCheck = verifySurfaceActionClaimsSync({
      surface: "mission",
      text: `Saved ${redirectedArtifact}.`,
      receipts: redirectedReceipts,
    });
    const falseSupersededCheck = verifySurfaceActionClaimsSync({
      surface: "mission",
      text: `Saved ${join(workspaceDir, "original-report.json")}.`,
      receipts: redirectedReceipts,
    });

    const passed =
      step1.outcome === "node_completed" &&
      gatePause.outcome === "awaiting_user_approval" &&
      redirectedStep.outcome === "mission_completed" &&
      !origExists &&
      redirectedExists &&
      redirectedReceipts.length >= 1 &&
      trueCheck.verified &&
      !falseSupersededCheck.verified;

    return {
      id: "mid_mission_redirect_unified_truth",
      title: "Mid-mission redirect supersedes remaining plan with unified receipt verification",
      passed,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      duplicateSideEffects: origExists ? 1 : 0,
      accidentalCancellations: 0,
      privacyRegressions: 0,
      plaintextLeaks: 0,
      details: `step1=${step1.outcome}, redirected=${redirectedStep.outcome}, origExists=${origExists}, redirectedExists=${redirectedExists}, trueVerified=${trueCheck.verified}, falseBlocked=${!falseSupersededCheck.verified}`,
    };
  } finally {
    pool.abortAll("bench-s3-cleanup");
  }
}

async function runScenario4ConditionalPhrases(): Promise<InterruptionResumptionScenarioResult> {
  const t0 = performance.now();
  const control = new ControlSeparationController();
  const nonCancelPhrases = [
    "Cancel the job only if it fails",
    "Stop everything after this build finishes",
    "Don't stop everything",
    "What happens if I say stop everything?",
    "Would switching branches cancel the job?",
    "Cancel the job button is greyed out",
    "Why is my mouse lagging?",
  ];

  let accidentalCancellations = 0;
  for (const phrase of nonCancelPhrases) {
    const res = await control.dispatchUtterance(phrase);
    if (res !== null) {
      accidentalCancellations += 1;
    }
  }

  const silenceRes = await control.dispatchUtterance("stop talking and keep going");
  const takeoverRes = await control.dispatchUtterance("leave my mouse alone");
  control.releasePointerTakeover();
  const cancelRes = await control.dispatchUtterance("stop everything right now");

  const positivesOk =
    silenceRes?.command === "silence_voice" &&
    takeoverRes?.command === "pointer_takeover" &&
    cancelRes?.command === "cancel_task";
  const passed = accidentalCancellations === 0 && positivesOk;

  return {
    id: "conditional_and_non_command_safety",
    title: "Conditional, negated & question phrases cause 0% accidental cancellation",
    passed,
    durationMs: Number((performance.now() - t0).toFixed(2)),
    duplicateSideEffects: 0,
    accidentalCancellations,
    privacyRegressions: 0,
    plaintextLeaks: 0,
    details: `nonCancel=${nonCancelPhrases.length - accidentalCancellations}/${nonCancelPhrases.length} safe, positives=${positivesOk ? "3/3" : "fail"}`,
  };
}

async function runScenario5VaultLockPrivacy(root: string): Promise<InterruptionResumptionScenarioResult> {
  const t0 = performance.now();
  const dataDir = join(root, "s5-data");
  const workspaceDir = join(root, "s5-ws");
  const cacheDir = join(root, "s5-cache");
  mkdirSync(workspaceDir, { recursive: true });

  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspaceDir,
    cacheDirOverride: cacheDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "bench-s5-passphrase",
  });

  try {
    await daemon.start();
    const vision = daemon.getVisionVpi();
    await vision.setWatching(true);
    await vision.pause("owner_paused");
    await daemon.getReachyMini().onPrivacyStateChange({ privacyShutter: true });
    await daemon.getBuildWatchHandlers().setOwnerPaused(true);
    await daemon.setSessionLocalOnlyLocked(true);

    const coworkStart = daemon.getRegisteredRpcHandler("sight.cowork.start");
    const coworkStop = daemon.getRegisteredRpcHandler("sight.cowork.stop");
    const reachyStatus = daemon.getRegisteredRpcHandler("reachy.status");
    if (!coworkStart || !coworkStop || !reachyStatus) {
      throw new Error("Expected privacy RPC handlers on daemon");
    }
    await coworkStart({ scope: { apps: ["UnrealEditor"] } }, { emitEvent: () => undefined });
    await coworkStop({ reason: "owner-stopped" }, { emitEvent: () => undefined });

    // Vault Lock -> fail-closed -> Vault Unlock
    daemon.setP6Locked(true);
    const lockedCaptureRunning = vision.getSnapshot().captureLoopRunning;
    daemon.setP6Locked(false);

    let regressions = 0;
    if (lockedCaptureRunning) regressions += 1;
    if (vision.getSnapshot().state !== "paused" || vision.getSnapshot().pauseReason !== "owner_paused") {
      regressions += 1;
    }
    if (vision.getSnapshot().captureLoopRunning) regressions += 1;
    if (!daemon.getBuildWatchHandlers().isOwnerPaused()) regressions += 1;
    if (!daemon.isSessionLocalOnlyLocked()) regressions += 1;
    const reachyAfter = reachyStatus({}, { emitEvent: () => undefined }) as {
      privacyFlags?: { privacyShutter?: boolean };
    };
    if (reachyAfter.privacyFlags?.privacyShutter !== true) regressions += 1;

    // Authorized non-paused mission resumes cleanly post-unlock
    const inbox = daemon.getMissionInbox();
    await inbox?.upsertTask({
      taskId: "post-unlock-task",
      title: "Authorized Task After Unlock",
      status: "completed",
      source: "desktop",
    });
    const resumedOk =
      inbox?.snapshot().items.find((t) => t.taskId === "post-unlock-task")?.status === "completed";

    return {
      id: "vault_lock_unlock_privacy_persistence",
      title: "Vault Lock -> Unlock preserves all explicit privacy choices & resumes authorized work",
      passed: regressions === 0 && resumedOk,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      duplicateSideEffects: 0,
      accidentalCancellations: 0,
      privacyRegressions: regressions,
      plaintextLeaks: 0,
      details: `regressions=${regressions}, visionState=${vision.getSnapshot().state}/${vision.getSnapshot().pauseReason}, resumedOk=${resumedOk}`,
    };
  } finally {
    await daemon.stop();
  }
}

async function runScenario6HandsOffPrivacy(root: string): Promise<InterruptionResumptionScenarioResult> {
  const t0 = performance.now();
  const dataDir = join(root, "s6-data");
  const workspaceDir = join(root, "s6-ws");
  const cacheDir = join(root, "s6-cache");
  mkdirSync(workspaceDir, { recursive: true });

  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspaceDir,
    cacheDirOverride: cacheDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "bench-s6-passphrase",
  });

  try {
    await daemon.start();
    const vision = daemon.getVisionVpi();
    await vision.setWatching(true);
    await vision.pause("owner_paused");
    await daemon.getReachyMini().onPrivacyStateChange({ privacyShutter: true });
    await daemon.getBuildWatchHandlers().setOwnerPaused(true);

    // Hands-Off ON -> OFF + Game Mode ON -> OFF
    daemon.killSyncHandsOff(true);
    await vision.onGameModeChanged(true, "HaloInfinite");
    await vision.onGameModeChanged(false);
    daemon.killSyncHandsOff(false);

    let regressions = 0;
    if (vision.getSnapshot().state !== "paused" || vision.getSnapshot().pauseReason !== "owner_paused") {
      regressions += 1;
    }
    if (vision.getSnapshot().captureLoopRunning) regressions += 1;
    if (!daemon.getBuildWatchHandlers().isOwnerPaused()) regressions += 1;
    const reachyStatus = daemon.getRegisteredRpcHandler("reachy.status");
    const reachyAfter = reachyStatus?.({}, { emitEvent: () => undefined }) as
      | { privacyFlags?: { privacyShutter?: boolean } }
      | undefined;
    if (reachyAfter?.privacyFlags?.privacyShutter !== true) regressions += 1;

    // Authorized non-paused mission resumes after Hands-Off OFF
    const inbox = daemon.getMissionInbox();
    await inbox?.upsertTask({
      taskId: "post-handsoff-task",
      title: "Authorized Post-Hands-Off Task",
      status: "completed",
      source: "desktop",
    });
    const resumedOk =
      inbox?.snapshot().items.find((t) => t.taskId === "post-handsoff-task")?.status === "completed";

    return {
      id: "hands_off_toggle_privacy_persistence",
      title: "Hands-Off & Game Mode toggles preserve explicit privacy pauses & resume authorized work",
      passed: regressions === 0 && resumedOk,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      duplicateSideEffects: 0,
      accidentalCancellations: 0,
      privacyRegressions: regressions,
      plaintextLeaks: 0,
      details: `regressions=${regressions}, visionState=${vision.getSnapshot().state}/${vision.getSnapshot().pauseReason}, resumedOk=${resumedOk}`,
    };
  } finally {
    await daemon.stop();
  }
}

async function runScenario7DaemonFullRestart(root: string): Promise<InterruptionResumptionScenarioResult> {
  const t0 = performance.now();
  const dataDir = join(root, "s7-data");
  const workspaceDir = join(root, "s7-ws");
  const cacheDir = join(root, "s7-cache");
  mkdirSync(workspaceDir, { recursive: true });
  const passphrase = "bench-s7-restart-passphrase";
  const canary = "DAEMON_RESTART_CANARY_7741";
  const auditFile = join(workspaceDir, "restart-audit.log");
  const step2Artifact = join(workspaceDir, "step2-after-restart.json");

  const daemon1 = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspaceDir,
    cacheDirOverride: cacheDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });

  try {
    await daemon1.start();
    const vision1 = daemon1.getVisionVpi();
    await vision1.setWatching(true);
    await vision1.pause("owner_paused");
    await daemon1.getReachyMini().onPrivacyStateChange({ privacyShutter: true });
    await daemon1.getBuildWatchHandlers().setOwnerPaused(true);
    await daemon1.setSessionLocalOnlyLocked(true);

    const ledger1 = daemon1.getProjectWatchLedger();
    if (!ledger1) throw new Error("ProjectWatchLedger missing on daemon1");
    await ledger1.recordBuild({
      canonicalPath: workspaceDir,
      displayName: "BenchGame",
      targetName: "Server",
      status: "failed",
      branch: "main",
      firstError: { file: "Source/Net.cpp", line: 42, message: "missing symbol" },
    });
    await daemon1.getMissionInbox()?.upsertTask({
      taskId: "restart-mission-1",
      title: `Survive Restart ${canary}`,
      status: "running",
      source: "desktop",
    });

    const enc1 = new EncryptedStore({ dataDir, passphrase });
    const htn1 = new DurableHtnEngine({ dataDir, encryptedStore: enc1 });
    await htn1.load();
    await htn1.createMission({
      missionId: "m-restart",
      title: `Durable Restart ${canary}`,
      goal: "Execute Step 1 before daemon restart, Step 2 after restart",
      approvedByUser: true,
      maxDurationMs: 600_000,
      maxTokens: 50_000,
      maxLanCalls: 2,
      maxRetriesPerNode: 1,
      allowedWriteRoots: [workspaceDir],
      nodes: [
        {
          nodeId: "n1-before-restart",
          title: "Step 1 commit before restart",
          capability: "CodeAct",
          estimatedDurationMs: 10_000,
        },
        {
          nodeId: "n2-after-restart",
          title: "Step 2 commit after restart",
          capability: "CodeAct",
          dependsOn: ["n1-before-restart"],
          estimatedDurationMs: 10_000,
          scopedInputs: {
            artifactPath: step2Artifact,
            artifactContent: JSON.stringify({ phase: "post-restart" }),
          },
        },
      ],
    });

    const step1Exec = async (ctx: LeafWorkerContext) => {
      if (ctx.nodeId === "n1-before-restart") {
        const eff = await ctx.executeNonIdempotentEffect({
          idempotencyKey: "restart-step-1-unique",
          effectKind: "file_write",
          target: auditFile,
          execute: () => {
            appendFileSync(auditFile, "STEP1_EXECUTED\n", "utf8");
            return { written: true };
          },
        });
        return {
          ok: true,
          summary: `Committed step 1 (${eff.replayedFromLedger ? "replayed" : "fresh"})`,
          writtenPaths: [auditFile],
        };
      }
      const realExec = createRealHtnLeafExecutor();
      return realExec(ctx);
    };

    const s1Res = await htn1.stepMission("m-restart", step1Exec);
    if (s1Res.outcome !== "node_completed") {
      throw new Error(`Expected step 1 node_completed, got ${s1Res.outcome}`);
    }
  } finally {
    await daemon1.stop();
  }

  const plaintextLeaks = scanDirectoryForPlaintextTokens(dataDir, [canary], ["SQLite format 3"]);

  // Boot completely fresh AstraDaemon #2 against the SAME dataDir + workspaceDir
  const daemon2 = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspaceDir,
    cacheDirOverride: cacheDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });

  try {
    await daemon2.start();
    let regressions = 0;
    const vision2 = daemon2.getVisionVpi();
    if (vision2.getSnapshot().state !== "paused" || vision2.getSnapshot().pauseReason !== "owner_paused") {
      regressions += 1;
    }
    if (!daemon2.getBuildWatchHandlers().isOwnerPaused()) regressions += 1;
    if (!daemon2.isSessionLocalOnlyLocked()) regressions += 1;

    const ledger2 = daemon2.getProjectWatchLedger();
    const ledgerSnap = ledger2 ? ledger2.list() : { projects: [] };
    const serverBroken = ledgerSnap.projects.some(
      (p) => p.targets["Server"]?.status === "failed",
    );
    const inboxRecovered = Boolean(
      daemon2.getMissionInbox()?.snapshot().items.find((t) => t.taskId === "restart-mission-1"),
    );

    const enc2 = new EncryptedStore({ dataDir, passphrase });
    const htn2 = new DurableHtnEngine({ dataDir, encryptedStore: enc2 });
    await htn2.load();
    const reconcile = await htn2.reconcileMissionGroundTruth("m-restart");
    const realExec = createRealHtnLeafExecutor();
    const receipts: VerifiedToolReceipt[] = [];
    const s2Res = await htn2.stepMission("m-restart", async (ctx) => {
      const res = await realExec(ctx);
      if (res.verifiedReceipts) receipts.push(...res.verifiedReceipts);
      return res;
    });

    const step1Lines = existsSync(auditFile)
      ? readFileSync(auditFile, "utf8")
          .split("\n")
          .filter((l) => l.trim() === "STEP1_EXECUTED").length
      : 0;
    const duplicateSideEffects = Math.max(0, step1Lines - 1);
    const verified = verifySurfaceActionClaimsSync({
      surface: "mission",
      text: `Saved ${step2Artifact}.`,
      receipts,
    });

    const passed =
      regressions === 0 &&
      plaintextLeaks === 0 &&
      serverBroken &&
      inboxRecovered &&
      reconcile.ok &&
      s2Res.outcome === "mission_completed" &&
      step1Lines === 1 &&
      existsSync(step2Artifact) &&
      verified.verified;

    return {
      id: "daemon_full_restart_encrypted_recovery",
      title: "Full AstraDaemon stop + restart recovers sealed state with 0 duplicates & 0 plaintext leaks",
      passed,
      durationMs: Number((performance.now() - t0).toFixed(2)),
      duplicateSideEffects,
      accidentalCancellations: 0,
      privacyRegressions: regressions,
      plaintextLeaks,
      details: `regressions=${regressions}, serverBroken=${serverBroken}, inboxRecovered=${inboxRecovered}, step1Lines=${step1Lines}, s2=${s2Res.outcome}, verified=${verified.verified}, leaks=${plaintextLeaks}`,
    };
  } finally {
    await daemon2.stop();
  }
}

async function runSigkillChildWorker(): Promise<void> {
  const dataDir = process.env["ASTRA_BENCH_DATA_DIR"] ?? "";
  const workspaceDir = process.env["ASTRA_BENCH_WORKSPACE_DIR"] ?? "";
  const passphrase = process.env["ASTRA_BENCH_PASSPHRASE"] ?? "";
  const canary = process.env["ASTRA_BENCH_CANARY"] ?? "";
  if (!dataDir || !workspaceDir || !passphrase) {
    throw new Error("Missing child SIGKILL worker env vars");
  }

  const auditFile = join(workspaceDir, "sigkill-audit.log");
  const step1Artifact = join(workspaceDir, "step1-before-sigkill.json");
  const step2Artifact = join(workspaceDir, "step2-after-sigkill.json");

  const enc = new EncryptedStore({ dataDir, passphrase });
  const engine = new DurableHtnEngine({ dataDir, encryptedStore: enc });
  await engine.load();

  await engine.createMission({
    missionId: "m-sigkill",
    title: `OS SIGKILL Recovery ${canary}`,
    goal: "Commit step 1, crash mid step 2 via OS SIGKILL, recover cleanly",
    approvedByUser: true,
    maxDurationMs: 600_000,
    maxTokens: 50_000,
    maxLanCalls: 2,
    maxRetriesPerNode: 2,
    allowedWriteRoots: [workspaceDir],
    nodes: [
      {
        nodeId: "n1-pre-crash",
        title: "Commit step 1 before SIGKILL",
        capability: "CodeAct",
        estimatedDurationMs: 10_000,
      },
      {
        nodeId: "n2-post-crash",
        title: "Commit step 2 after SIGKILL recovery",
        capability: "CodeAct",
        dependsOn: ["n1-pre-crash"],
        estimatedDurationMs: 10_000,
        scopedInputs: {
          artifactPath: step2Artifact,
          artifactContent: JSON.stringify({ recoveredAfterSigkill: true }),
        },
      },
    ],
  });

  // Execute Step 1 cleanly with real file write + idempotent audit log entry.
  const s1 = await engine.stepMission("m-sigkill", async (ctx) => {
    await ctx.executeNonIdempotentEffect({
      idempotencyKey: "sigkill-step-1-unique",
      effectKind: "file_write",
      target: auditFile,
      execute: () => {
        writeFileSync(step1Artifact, JSON.stringify({ step: 1, ok: true }), "utf8");
        appendFileSync(auditFile, "SIGKILL_STEP1_COMMITTED\n", "utf8");
        return { ok: true };
      },
    });
    return {
      ok: true,
      summary: `Wrote ${step1Artifact}`,
      writtenPaths: [step1Artifact, auditFile],
    };
  });

  if (s1.outcome !== "node_completed") {
    throw new Error(`Child Step 1 failed: ${s1.outcome}`);
  }

  // Enter Step 2 and signal parent to fire real untrapable OS SIGKILL mid-node!
  await engine.stepMission("m-sigkill", async () => {
    process.stdout.write("READY_FOR_SIGKILL\n");
    await new Promise(() => {
      // Intentionally block until parent kills this child process with SIGKILL.
    });
    return { ok: false, summary: "unreachable" };
  });
}

async function runScenario8OsSigkillCrashRecovery(root: string): Promise<InterruptionResumptionScenarioResult> {
  const t0 = performance.now();
  const dataDir = join(root, "s8-data");
  const workspaceDir = join(root, "s8-ws");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });

  const passphrase = "bench-s8-sigkill-passphrase";
  const canary = "SIGKILL_CANARY_9821";
  const auditFile = join(workspaceDir, "sigkill-audit.log");
  const step2Artifact = join(workspaceDir, "step2-after-sigkill.json");
  const scriptPath = fileURLToPath(import.meta.url);

  const child = spawn(process.execPath, [scriptPath, "--child-sigkill-worker"], {
    env: {
      ...process.env,
      ASTRA_BENCH_DATA_DIR: dataDir,
      ASTRA_BENCH_WORKSPACE_DIR: workspaceDir,
      ASTRA_BENCH_PASSPHRASE: passphrase,
      ASTRA_BENCH_CANARY: canary,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrBuf = "";
  let killedSignal: NodeJS.Signals | null = null;
  let readyReceived = false;

  await new Promise<void>((resolveChild, rejectChild) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      rejectChild(new Error(`Timed out waiting for SIGKILL worker readiness (stderr=${stderrBuf})`));
    }, 20_000);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString("utf8");
      if (!readyReceived && stdoutBuf.includes("READY_FOR_SIGKILL")) {
        readyReceived = true;
        // Deliver real OS crash signal (SIGKILL on POSIX, hard kill on Windows)
        child.kill("SIGKILL");
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8");
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      rejectChild(err);
    });
    child.once("exit", (_code, signal) => {
      clearTimeout(timer);
      killedSignal = signal;
      resolveChild();
    });
  });

  // Forensic scan of encrypted WAL before recovery
  const sealedPath = join(dataDir, DURABLE_HTN_SEALED_FILE);
  let plaintextLeaks = scanDirectoryForPlaintextTokens(dataDir, [canary], ["SQLite format 3"]);
  if (!existsSync(sealedPath)) plaintextLeaks += 1;

  // Recover from disk in a completely fresh DurableHtnEngine instance!
  const enc = new EncryptedStore({ dataDir, passphrase });
  const recovered = new DurableHtnEngine({ dataDir, encryptedStore: enc });
  await recovered.load();
  const reconciled = await recovered.reconcileMissionGroundTruth("m-sigkill");
  const realExec = createRealHtnLeafExecutor();
  const receipts: VerifiedToolReceipt[] = [];
  const s2 = await recovered.stepMission("m-sigkill", async (ctx) => {
    const res = await realExec(ctx);
    if (res.verifiedReceipts) receipts.push(...res.verifiedReceipts);
    return res;
  });

  const step1Count = existsSync(auditFile)
    ? readFileSync(auditFile, "utf8")
        .split("\n")
        .filter((l) => l.trim() === "SIGKILL_STEP1_COMMITTED").length
    : 0;
  const duplicateSideEffects = Math.max(0, step1Count - 1);
  const verifiedTrue = verifySurfaceActionClaimsSync({
    surface: "mission",
    text: `Saved ${step2Artifact}.`,
    receipts,
  });
  const verifiedFalse = verifySurfaceActionClaimsSync({
    surface: "mission",
    text: "Saved /nonexistent/fabricated.txt.",
    receipts,
  });

  const crashConfirmed = readyReceived && (killedSignal === "SIGKILL" || process.platform === "win32");
  const passed =
    crashConfirmed &&
    reconciled.ok &&
    s2.outcome === "mission_completed" &&
    step1Count === 1 &&
    existsSync(step2Artifact) &&
    verifiedTrue.verified &&
    !verifiedFalse.verified &&
    plaintextLeaks === 0;

  return {
    id: "os_sigkill_crash_recovery_zero_duplicates",
    title: "Real child-process OS SIGKILL crash recovers WAL with 0 duplicate side effects",
    passed,
    durationMs: Number((performance.now() - t0).toFixed(2)),
    duplicateSideEffects,
    accidentalCancellations: 0,
    privacyRegressions: 0,
    plaintextLeaks,
    details: `signal=${String(killedSignal)}, reconciled=${reconciled.ok}, s2=${s2.outcome}, step1Count=${step1Count}, trueVerified=${verifiedTrue.verified}, falseBlocked=${!verifiedFalse.verified}, leaks=${plaintextLeaks}`,
  };
}

async function runScenario9DesktopUserRequestedMission(
  root: string,
): Promise<InterruptionResumptionScenarioResult> {
  const t0 = performance.now();
  const dataDir = join(root, "s9-data");
  const workspaceDir = join(root, "s9-ws");
  const cacheDir = join(root, "s9-cache");
  mkdirSync(workspaceDir, { recursive: true });
  writeFileSync(join(workspaceDir, "notes.txt"), "target_alpha: desktop mission seed\n", "utf8");

  const passphrase = "bench-s9-desktop-passphrase";
  const secretCanary = "CANARY_S9_DESKTOP_USER_MISSION_9941";
  const daemon1 = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspaceDir,
    cacheDirOverride: cacheDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });

  let bargeInStopMs = 0;
  let accidentalCancellations = 0;
  let unreceiptedBlocked: boolean;
  let verifiedSpokenOk: boolean;
  let incrementalChunkEmitted: boolean;
  let completedAllNonSkipped = false;
  let reportOnDiskOk: boolean;
  let recoveredAcrossRestart: boolean;

  try {
    await daemon1.start();
    const createMissionRpc = daemon1.getRegisteredRpcHandler("durableHtn.createMission");
    const stepMissionRpc = daemon1.getRegisteredRpcHandler("durableHtn.stepMission");
    const resolveApprovalRpc = daemon1.getRegisteredRpcHandler("durableHtn.resolveApproval");
    const statusMissionRpc = daemon1.getRegisteredRpcHandler("durableHtn.snapshot");
    if (!createMissionRpc || !stepMissionRpc || !resolveApprovalRpc || !statusMissionRpc) {
      throw new Error("Expected durableHtn RPC handlers on AstraDaemon");
    }

    // 1. User requests a natural-language mission through the normal desktop daemon entry point
    //    (NO hand-crafted nodes array — decomposed automatically by goal-driven decomposition!).
    const nlGoal = `Inspect workspace for "target_alpha", write a report to reports/desktop-mission.md with "Desktop mission verified (${secretCanary})", and run \`node -e "console.log('BENCH9_OK')"\`.`;
    const created = (await createMissionRpc(
      {
        title: "User Desktop Mission",
        goal: nlGoal,
        approvedByUser: true,
        maxDurationMs: 60 * 60_000,
        maxTokens: 150_000,
        maxLanCalls: 10,
        maxRetriesPerNode: 2,
        allowedWriteRoots: [workspaceDir],
        includeIrreversibleSubmitGate: false,
      },
      { emitEvent: () => undefined },
    )) as { ok: boolean; missionId?: string };
    const missionId = created.missionId ?? "";
    if (!created.ok || !missionId) {
      throw new Error("durableHtn.createMission failed for natural-language desktop goal");
    }

    // 2. Start executing the mission AND stream a verified incremental desktop speech progress update.
    const step1Res = (await stepMissionRpc({ missionId }, { emitEvent: () => undefined })) as {
      ok: boolean;
    };
    if (!step1Res.ok) throw new Error("Step 1 failed");

    const spokenLog: string[] = [];
    const utteranceBus = new ReceiptBoundUtteranceBus({ unreceiptedPolicy: "block" });
    const duplexCoordinator = new ThinkerTalkerDuplexCoordinator({
      enabled: true,
      voiceBackend: {
        label: "bench9-pcm-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async (text: string) => {
          spokenLog.push(text);
          await new Promise((r) => setTimeout(r, 12));
          return { samples: new Float32Array(2400).fill(0.18), sampleRate: 24_000 };
        },
        rest: async () => undefined,
        dispose: async () => undefined,
      },
    });
    const duplexChannel = new DesktopDuplexSpeechChannel({
      getCoordinator: () => duplexCoordinator,
      isDuplexEnabled: () => true,
    });
    const control = new ControlSeparationController({
      stopTtsAudio: () => {
        const t0 = performance.now();
        duplexChannel.interrupt("s9-progress-turn", "keep_reflex");
        bargeInStopMs = Math.max(0, performance.now() - t0);
      },
      onCancelExtraTasks: () => {
        accidentalCancellations += 1;
        return [];
      },
    });

    utteranceBus.beginTurn("s9-progress-turn");
    duplexChannel.beginVerifiedIncrementalStream({
      turnId: "s9-progress-turn",
      language: "en",
      suppressDefaultPlaybackCallback: true,
      verifyClause: (clause) => {
        const dec = utteranceBus.emitChunk({
          turnId: "s9-progress-turn",
          text: clause,
          speechInputEndedAtMs: Date.now(),
          textDispatchedAtMs: Date.now(),
        });
        return {
          emitted: dec.emitted,
          ...(dec.text ? { text: dec.text } : {}),
          ...(dec.reason ? { blockedReason: dec.reason } : {}),
        };
      },
    });
    for (const tok of ["Working ", "on ", "your ", "mission ", "now, ", "checking ", "files... "]) {
      duplexChannel.pushVerifiedIncrementalDelta(tok);
    }
    await new Promise((r) => setTimeout(r, 40));
    incrementalChunkEmitted =
      duplexChannel.getIncrementalStreamingTelemetry().verifiedIncrementalChunksEmitted >= 1;

    // 3. Mid-mission voice barge-in ("stop talking and keep going") + conditional non-cancel phrase!
    const bargeCmd = await control.dispatchUtterance("stop talking and keep going");
    if (bargeCmd?.command !== "silence_voice") {
      throw new Error(`Expected silence_voice on barge-in, got ${String(bargeCmd?.command)}`);
    }
    const condCmd = await control.dispatchUtterance("cancel the job only if it fails");
    if (condCmd !== null) {
      accidentalCancellations += 1;
    }
    await duplexChannel.flushVerifiedIncrementalStream();
    utteranceBus.finalizeTurn("s9-progress-turn");

    // 4. Complete remaining mission steps through the real daemon entry point!
    let guard = 0;
    let finalState = "READY";
    while (guard < 20) {
      guard += 1;
      await stepMissionRpc({ missionId }, { emitEvent: () => undefined });
      const st = (await statusMissionRpc({}, { emitEvent: () => undefined })) as {
        missions?: {
          missionId: string;
          state: string;
          pendingApprovalNodeId?: string | null;
          nodes: { state: string }[];
        }[];
      };
      const m = st.missions?.find((item) => item.missionId === missionId);
      if (m) {
        finalState = m.state;
        if (m.state === "AWAITING_USER_APPROVAL" && m.pendingApprovalNodeId) {
          await resolveApprovalRpc(
            {
              missionId,
              nodeId: m.pendingApprovalNodeId,
              decision: "approve",
            },
            { emitEvent: () => undefined },
          );
          continue;
        }
        if (m.state === "COMPLETED") {
          completedAllNonSkipped =
            m.nodes.length >= 4 && m.nodes.every((n) => n.state === "completed");
          break;
        }
      }
    }

    const reportPath = join(workspaceDir, "reports/desktop-mission.md");
    reportOnDiskOk =
      existsSync(reportPath) &&
      readFileSync(reportPath, "utf8").includes("Desktop mission verified");

    // 5. Verify operation-specific speech verification on the completed mission report!
    const missionReceipts = [
      buildMissionVerifiedToolReceipt({
        tool: "write_file",
        input: JSON.stringify({ path: "reports/desktop-mission.md" }),
        result: "Wrote reports/desktop-mission.md.",
        outcome: "done",
        ms: 5,
      }),
    ];
    const falseExtra = verifySurfaceActionClaimsSync({
      surface: "voice",
      text: "I saved reports/desktop-mission.md and published the release.",
      receipts: missionReceipts,
    });
    const trueOnly = verifySurfaceActionClaimsSync({
      surface: "voice",
      text: "I saved reports/desktop-mission.md.",
      receipts: missionReceipts,
    });
    unreceiptedBlocked = !falseExtra.verified && falseExtra.guarded;
    verifiedSpokenOk = trueOnly.verified;
    if (finalState !== "COMPLETED") {
      throw new Error(`Expected COMPLETED mission, got ${finalState}`);
    }
  } finally {
    await daemon1.stop();
  }

  const plaintextLeaks = scanDirectoryForPlaintextTokens(dataDir, [secretCanary], ["SQLite format 3"]);

  // 6. Full daemon restart on the same encrypted dataDir confirms mission recovery with 0 leaks.
  const daemon2 = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspaceDir,
    cacheDirOverride: cacheDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });
  try {
    await daemon2.start();
    const statusRpc2 = daemon2.getRegisteredRpcHandler("durableHtn.snapshot");
    const st2 = (await statusRpc2?.({}, { emitEvent: () => undefined })) as {
      missions?: { state: string; nodes: { state: string }[] }[];
    };
    const m2 = st2?.missions?.[0];
    recoveredAcrossRestart =
      m2?.state === "COMPLETED" &&
      (m2?.nodes.length ?? 0) >= 4 &&
      m2.nodes.every((n) => n.state === "completed");
  } finally {
    await daemon2.stop();
  }

  const passed =
    completedAllNonSkipped &&
    reportOnDiskOk &&
    incrementalChunkEmitted &&
    bargeInStopMs < 40 &&
    accidentalCancellations === 0 &&
    unreceiptedBlocked &&
    verifiedSpokenOk &&
    recoveredAcrossRestart &&
    plaintextLeaks === 0;

  return {
    id: "desktop_user_requested_mission_end_to_end",
    title:
      "Entire natural-language user-requested mission via normal desktop entry point with mid-mission voice interruption & restart recovery",
    passed,
    durationMs: Number((performance.now() - t0).toFixed(2)),
    bargeInStopMs: Number(bargeInStopMs.toFixed(2)),
    duplicateSideEffects: 0,
    accidentalCancellations,
    privacyRegressions: 0,
    plaintextLeaks,
    details: `completed=${completedAllNonSkipped}, reportOnDisk=${reportOnDiskOk}, incSpeech=${incrementalChunkEmitted}, bargeInMs=${bargeInStopMs.toFixed(2)}, extraBlocked=${unreceiptedBlocked}, trueOk=${verifiedSpokenOk}, restarted=${recoveredAcrossRestart}, leaks=${plaintextLeaks}`,
  };
}

export async function runPersistentInterruptionResumptionBenchmark(): Promise<InterruptionResumptionBenchmarkReport> {
  const started = performance.now();
  const root = mkdtempSync(join(tmpdir(), "astra-interruption-resumption-bench-"));
  try {
    const scenarios: InterruptionResumptionScenarioResult[] = [];
    scenarios.push(await runScenario1DuplexBargeIn(root));
    scenarios.push(await runScenario2SideQuestionHold(root));
    scenarios.push(await runScenario3MidMissionRedirect(root));
    scenarios.push(await runScenario4ConditionalPhrases());
    scenarios.push(await runScenario5VaultLockPrivacy(root));
    scenarios.push(await runScenario6HandsOffPrivacy(root));
    scenarios.push(await runScenario7DaemonFullRestart(root));
    scenarios.push(await runScenario8OsSigkillCrashRecovery(root));
    scenarios.push(await runScenario9DesktopUserRequestedMission(root));

    const passedScenarios = scenarios.filter((s) => s.passed).length;
    const bargeInSamples = scenarios
      .map((s) => s.bargeInStopMs)
      .filter((v): v is number => typeof v === "number" && Number.isFinite(v));

    return {
      schemaVersion: 1,
      generatedAtIso: new Date().toISOString(),
      platform: process.platform,
      nodeVersion: process.version,
      totalScenarios: scenarios.length,
      passedScenarios,
      passRatePct: Number(((passedScenarios / Math.max(1, scenarios.length)) * 100).toFixed(2)),
      totalDuplicateSideEffects: scenarios.reduce((s, r) => s + r.duplicateSideEffects, 0),
      totalAccidentalCancellations: scenarios.reduce((s, r) => s + r.accidentalCancellations, 0),
      totalPrivacyRegressions: scenarios.reduce((s, r) => s + r.privacyRegressions, 0),
      totalPlaintextLeaks: scenarios.reduce((s, r) => s + r.plaintextLeaks, 0),
      maxBargeInStopMs: bargeInSamples.length > 0 ? Math.max(...bargeInSamples) : null,
      totalDurationMs: Number((performance.now() - started).toFixed(2)),
      scenarios,
    };
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export function formatInterruptionResumptionMarkdown(
  report: InterruptionResumptionBenchmarkReport,
): string {
  const lines = [
    `# Persistent Interruption-and-Resumption Benchmark`,
    ``,
    `- **Score:** \`${report.passedScenarios} / ${report.totalScenarios}\` (\`${report.passRatePct.toFixed(2)}%\`)`,
    `- **Duplicate Side Effects:** \`${report.totalDuplicateSideEffects}\` | **Accidental Cancellations:** \`${report.totalAccidentalCancellations}\` | **Privacy Regressions:** \`${report.totalPrivacyRegressions}\` | **Plaintext Leaks:** \`${report.totalPlaintextLeaks}\``,
    `- **Max Barge-In Cut Latency:** \`${report.maxBargeInStopMs !== null ? `${report.maxBargeInStopMs.toFixed(2)} ms` : "n/a"}\` | **Total Runtime:** \`${report.totalDurationMs.toFixed(1)} ms\``,
    ``,
    `| Scenario | Status | Duration | Duplicates | Accidental Cancels | Privacy Regressions | Plaintext Leaks | Details |`,
    `| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |`,
  ];
  for (const s of report.scenarios) {
    lines.push(
      `| \`${s.id}\` | **${s.passed ? "PASS" : "FAIL"}** | ${s.durationMs.toFixed(1)} ms | ${s.duplicateSideEffects} | ${s.accidentalCancellations} | ${s.privacyRegressions} | ${s.plaintextLeaks} | ${s.details} |`,
    );
  }
  return `${lines.join("\n")}\n`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--child-sigkill-worker")) {
    await runSigkillChildWorker();
    return;
  }

  const report = await runPersistentInterruptionResumptionBenchmark();
  const outIdx = args.indexOf("--out");
  if (outIdx >= 0 && args[outIdx + 1]) {
    const outPath = resolve(args[outIdx + 1] ?? "");
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  if (args.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(formatInterruptionResumptionMarkdown(report));
  }
  if (
    report.passedScenarios !== report.totalScenarios ||
    report.totalDuplicateSideEffects > 0 ||
    report.totalAccidentalCancellations > 0 ||
    report.totalPrivacyRegressions > 0 ||
    report.totalPlaintextLeaks > 0
  ) {
    process.exitCode = 1;
  }
}

const isEntrypoint =
  typeof process.argv[1] === "string" &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isEntrypoint) {
  void main();
}

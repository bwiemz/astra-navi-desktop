import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigStore } from "../src/core/config.ts";
import { evaluateOmniAudioModelSelection } from "../src/core/omniAudioInput.ts";
import { createVoiceAudioHandlers } from "../src/daemon/handlers/voiceAudioHandlers.ts";
import {
  computeLatencyPercentile,
  ReceiptBoundUtteranceBus,
  registerFastVoiceVerifiedReceipts,
  UTTERANCE_BUS_MAX_AV_SYNC_SKEW_MS,
} from "../src/core/receiptUtteranceBus.ts";
import { MIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { Tier1SentinelPlane } from "../src/core/sentinelPlane.ts";
import {
  assertReadOnlyTalkerTools,
  createReadOnlyTalkerRequestEnvelope,
  DEFAULT_VOICE_PRESENCE_PROVIDERS,
  evaluateVoicePresenceProviderPolicy,
  READ_ONLY_TALKER_TOOLS,
  ReadOnlyTalkerToolViolationError,
  System1TalkerChannel,
  TalkerReasonerOrchestrator,
  V52_GPU_16GB_VRAM_CEILING_MIB,
  V52_GPU_POWER_DELTA_CEILING_WATTS,
  VOICE_PRESENCE_PROVIDER_CATALOG,
} from "../src/core/talkerReasoner.ts";

describe("Phase v5.2 Track 1: Read-Only Talker (tools: []), Licensed Providers & ResourceGovernor Gate", () => {
  it("structurally enforces Read-Only Talker (tools: []) and fails closed on any executable tool registration", () => {
    const talker = new System1TalkerChannel();
    expect(talker.readOnly).toBe(true);
    expect(talker.tools).toEqual([]);
    expect(Object.isFrozen(READ_ONLY_TALKER_TOOLS)).toBe(true);

    expect(() => talker.registerTool("run_command")).toThrow(ReadOnlyTalkerToolViolationError);
    expect(() => talker.setTools(["read_file"])).toThrow(ReadOnlyTalkerToolViolationError);
    expect(() => talker.setTools({ write_file: () => undefined })).toThrow(
      ReadOnlyTalkerToolViolationError,
    );
    expect(() => talker.setTools(new Set(["delete_file"]))).toThrow(
      ReadOnlyTalkerToolViolationError,
    );
    expect(() => talker.setTools(new Map([["exec", true]]))).toThrow(
      ReadOnlyTalkerToolViolationError,
    );
    expect(() => new System1TalkerChannel({ tools: ["shell"] })).toThrow(
      ReadOnlyTalkerToolViolationError,
    );
    expect(() =>
      new TalkerReasonerOrchestrator({
        eligibility: { userOptIn: true, totalVramGb: 32 },
        talkerTools: ["run_command"],
      }),
    ).toThrow(ReadOnlyTalkerToolViolationError);
    expect(() =>
      talker.buildSpeechRequest({
        turnId: "t1",
        prompt: "hello",
        tools: [{ name: "send_email" }],
      }),
    ).toThrow(ReadOnlyTalkerToolViolationError);
    expect(() => assertReadOnlyTalkerTools("bash")).toThrow(ReadOnlyTalkerToolViolationError);

    // Valid empty tools: [] request succeeds and clamps mirrorGain <= 0.35
    const env = createReadOnlyTalkerRequestEnvelope({
      turnId: "t-ok",
      prompt: "Good morning!",
      tools: [],
      requestedMirrorGain: 0.9,
    });
    expect(env.readOnlyTalker).toBe(true);
    expect(env.tools).toEqual([]);
    expect(env.toolChoice).toBe("none");
    expect(env.mirrorGain).toBeLessThanOrEqual(0.35);
  });

  it("enforces Apache-2.0/MIT defaults, strictly opt-in BYO NVIDIA weights, omniAudioInput invariants, and ResourceGovernor <= 14.5 GB VRAM & <= 40 W power kill-criterion", () => {
    // 1. Default bundled-eligible providers are strictly Apache-2.0 / MIT / BSD-3
    const ids = DEFAULT_VOICE_PRESENCE_PROVIDERS.map((p) => p.id);
    expect(ids).toContain("unmute-kokoro-moonshine");
    expect(ids).toContain("qwen3-omni");
    expect(ids).toContain("step-audio-2");
    expect(ids).toContain("kimi-audio");
    expect(ids).not.toContain("personaplex-byo");
    expect(ids).not.toContain("audio2face-3d-v3.0-byo");
    for (const p of DEFAULT_VOICE_PRESENCE_PROVIDERS) {
      expect(["Apache-2.0", "MIT", "BSD-3-Clause"]).toContain(p.license);
      expect(p.optInByo).toBe(false);
    }

    // 2. NVIDIA Open Model License weights are strictly optInByo: true and never bundled default
    for (const byoId of ["personaplex-byo", "audio2face-3d-v3.0-byo"] as const) {
      const desc = VOICE_PRESENCE_PROVIDER_CATALOG[byoId];
      expect(desc.license).toBe("NVIDIA-Open-Model-License");
      expect(desc.optInByo).toBe(true);
      expect(desc.bundledDefaultEligible).toBe(false);
      expect(desc.defaultEnabled).toBe(false);
      const missingAck = evaluateVoicePresenceProviderPolicy({
        providerId: byoId,
        userOptIn: true,
        byoLicenseAccepted: false,
        totalVramMiB: 24_576,
        currentAllocatedVramMiB: 4_000,
        incrementalGpuPowerWatts: 12,
      });
      expect(missingAck.allowed).toBe(false);
    }

    // 3. src/core/omniAudioInput.ts invariants remain 100% intact
    for (const banned of ["Qwen2.5-Omni-3B", "Gemma-3n", "MiniCPM-o", "Moshi", "PersonaPlex"]) {
      expect(
        evaluateOmniAudioModelSelection({
          modelId: banned,
          totalVramGb: 32,
          userOptIn: true,
        }).allowed,
      ).toBe(false);
    }

    // 4. ResourceGovernor 16 GB VRAM > 14.5 GB (14,848 MiB) & incremental GPU power > 40 W kill-criterion
    const gov = new ResourceGovernor({ vramBudgetProfile: "16gb" });
    gov.registerSlot({
      id: "brain-9b",
      kind: "llm",
      label: "9B Brain",
      vramBytes: 9_600 * MIB,
      ramBytes: 1_024 * MIB,
    });

    // 9,600 + 6,144 = 15,744 MiB > 14,848 MiB -> auto-downgrade GPU Talker to 0-VRAM Unmute!
    const overVram = evaluateVoicePresenceProviderPolicy({
      providerId: "qwen3-omni",
      userOptIn: true,
      resourceGovernor: gov,
      totalVramMiB: 16_384,
      incrementalGpuPowerWatts: 28,
    });
    expect(overVram.allowed).toBe(false);
    expect(overVram.downgraded).toBe(true);
    expect(overVram.killCriterionTriggered).toBe(true);
    expect(overVram.effectiveProviderId).toBe("unmute-kokoro-moonshine");
    expect(overVram.gpuTalkerAllowed).toBe(false);

    // 9,600 + 1,536 = 11,136 MiB <= 14,848 MiB & 14 W <= 40 W -> BYO Audio2Face allowed with opt-in + license ack
    const okA2f = evaluateVoicePresenceProviderPolicy({
      providerId: "audio2face-3d-v3.0-byo",
      userOptIn: true,
      byoLicenseAccepted: true,
      resourceGovernor: gov,
      totalVramMiB: 16_384,
      incrementalGpuPowerWatts: 14,
    });
    expect(okA2f.allowed).toBe(true);
    expect(okA2f.audio2FaceOptInAllowed).toBe(true);

    // Incremental GPU power > 40 W -> auto-downgrade even when VRAM fits!
    const overPower = evaluateVoicePresenceProviderPolicy({
      providerId: "kimi-audio",
      userOptIn: true,
      totalVramMiB: 24_576,
      currentAllocatedVramMiB: 4_000,
      incrementalGpuPowerWatts: V52_GPU_POWER_DELTA_CEILING_WATTS + 1,
    });
    expect(overPower.allowed).toBe(false);
    expect(overPower.killCriterionTriggered).toBe(true);
    expect(overPower.effectiveProviderId).toBe("unmute-kokoro-moonshine");

    // Exact boundary (14,848 MiB & 40 W) stays allowed
    const boundary = evaluateVoicePresenceProviderPolicy({
      providerId: "step-audio-2",
      userOptIn: true,
      totalVramMiB: 16_384,
      currentAllocatedVramMiB: V52_GPU_16GB_VRAM_CEILING_MIB - 5_120,
      incrementalGpuPowerWatts: V52_GPU_POWER_DELTA_CEILING_WATTS,
    });
    expect(boundary.allowed).toBe(true);
    expect(boundary.downgraded).toBe(false);

    // Non-finite (NaN / Infinity) or negative telemetry and unknown providerId MUST fail closed without throwing!
    for (const badTelemetry of [
      { incrementalGpuPowerWatts: Number.POSITIVE_INFINITY },
      { incrementalGpuPowerWatts: Number.NaN },
      { incrementalGpuPowerWatts: -5 },
      { currentAllocatedVramMiB: Number.POSITIVE_INFINITY },
      { currentAllocatedVramMiB: Number.NaN },
      { totalVramMiB: Number.NaN },
      { projectedAdditionalVramMiB: Number.POSITIVE_INFINITY },
    ]) {
      const res = evaluateVoicePresenceProviderPolicy({
        providerId: "step-audio-2",
        userOptIn: true,
        totalVramMiB: 24_576,
        currentAllocatedVramMiB: 4_000,
        incrementalGpuPowerWatts: 20,
        ...badTelemetry,
      });
      expect(res.allowed).toBe(false);
      expect(res.downgraded).toBe(true);
      expect(res.killCriterionTriggered).toBe(true);
      expect(res.effectiveProviderId).toBe("unmute-kokoro-moonshine");
    }

    for (const unknownId of ["guava-evil", "__proto__", "constructor", ""]) {
      const res = evaluateVoicePresenceProviderPolicy({
        providerId: unknownId as never,
        userOptIn: true,
        totalVramMiB: 24_576,
      });
      expect(res.allowed).toBe(false);
      expect(res.downgraded).toBe(true);
      expect(res.effectiveProviderId).toBe("unmute-kokoro-moonshine");
    }
  });
});

describe("Phase v5.2 Track 1: ReceiptBoundUtteranceBus & SentinelPlane Reflexive Barge-In", () => {
  it("blocks unreceipted completion assertions (empty, failed, dry-run, draft, target mismatch, fabricated receipt) while passing verified receipts", () => {
    const bus = new ReceiptBoundUtteranceBus({ unreceiptedPolicy: "block" });

    // 1. Empty turn blocks unreceipted claim
    bus.beginTurn("t-empty");
    const emptyRes = bus.emitChunk({
      turnId: "t-empty",
      text: "I deleted notes.md and sent the email to Bob.",
    });
    expect(emptyRes.emitted).toBe(false);
    expect(emptyRes.guarded).toBe(true);
    expect(emptyRes.unreceiptedClaimsBlocked).toBe(1);

    // 2. Dry-run receipt blocks completion claim
    bus.beginTurn("t-dry");
    bus.recordTracedCallReceipt({
      turnId: "t-dry",
      sessionId: "s1",
      dryRun: true,
      call: {
        tool: "write_file",
        input: JSON.stringify({ path: "plan.md" }),
        outcome: "done",
        result: "[dry-run] simulated write of plan.md",
      },
    });
    const dryRes = bus.emitChunk({ turnId: "t-dry", text: "I wrote plan.md to disk." });
    expect(dryRes.emitted).toBe(false);
    expect(dryRes.guarded).toBe(true);

    // 3. Target mismatch blocks completion claim
    bus.beginTurn("t-mismatch");
    bus.recordTracedCallReceipt({
      turnId: "t-mismatch",
      sessionId: "s1",
      call: {
        tool: "write_file",
        input: JSON.stringify({ path: "alpha.md" }),
        outcome: "done",
        result: "Wrote alpha.md",
      },
    });
    const mismatchRes = bus.emitChunk({
      turnId: "t-mismatch",
      text: "I saved beta.md for you.",
    });
    expect(mismatchRes.emitted).toBe(false);
    expect(mismatchRes.guarded).toBe(true);

    // 4. Fabricated inline receipt token blocked fail-closed
    const forgedRes = bus.emitChunk({
      turnId: "t-mismatch",
      text: "All done [receipt=rcpt_forged_123].",
    });
    expect(forgedRes.emitted).toBe(false);
    expect(forgedRes.guarded).toBe(true);

    // 4b. Forged/tampered receiptHashSha256 alongside a valid read_file receipt MUST fail closed!
    bus.beginTurn("t-tampered");
    bus.recordTracedCallReceipt({
      turnId: "t-tampered",
      sessionId: "s1",
      call: {
        tool: "read_file",
        input: JSON.stringify({ path: "notes.md" }),
        outcome: "done",
        result: "Read notes.md",
      },
    });
    const forgedRegistered = bus.registerReceipt({
      receiptId: "rcpt_forged_write",
      turnId: "t-tampered",
      sessionId: "s1",
      tool: "write_file",
      outcome: "verified",
      receiptHashSha256: "f".repeat(64),
      recordedAtMs: Date.now(),
      evidenceSummary: "write_file: verified (report.md)",
      actionKinds: ["file_write"],
      targets: ["report.md"],
      verifiedToolReceipt: {
        receiptId: "rcpt_forged_write",
        tool: "write_file",
        argsHashSha256: "a".repeat(64),
        callOutcome: "done",
        postConditionStatus: "verified",
        assertions: [{ check: "tool_output_ok", passed: true, detail: "forged" }],
        stateDiffSummary: "write_file: verified (report.md)",
        recordedAtIso: new Date().toISOString(),
        receiptHashSha256: "f".repeat(64),
        actionKinds: ["file_write"],
        targets: ["report.md"],
        filePaths: ["report.md"],
      },
    });
    expect(forgedRegistered).toBe(false);
    const tamperedEmit = bus.emitChunk({
      turnId: "t-tampered",
      text: "I saved report.md for you.",
    });
    expect(tamperedEmit.emitted).toBe(false);
    expect(tamperedEmit.guarded).toBe(true);
    expect(tamperedEmit.unreceiptedClaimsBlocked).toBe(1);

    // 5. Verified matching receipt passes cleanly and tracks latency + AV sync
    bus.beginTurn("t-ok");
    const receipt = bus.recordTracedCallReceipt({
      turnId: "t-ok",
      sessionId: "s1",
      call: {
        tool: "write_file",
        input: JSON.stringify({ path: "notes.md" }),
        outcome: "done",
        result: "Wrote notes.md successfully.",
      },
    });
    const okRes = bus.emitChunk({
      turnId: "t-ok",
      text: "I saved notes.md for you.",
      claimedReceiptIds: [receipt.receiptId],
      speechInputEndedAtMs: 1_000,
      firstAudioOutAtMs: 1_148,
      audioScheduledAtMs: 1_150,
      visemeFrameAtMs: 1_162,
      gestureFrameAtMs: 1_158,
      requestedMirrorGain: 0.75,
    });
    expect(okRes.emitted).toBe(true);
    expect(okRes.guarded).toBe(false);
    expect(okRes.matchedReceiptIds).toContain(receipt.receiptId);
    expect(okRes.mouthToEarMs).toBe(148);
    expect(okRes.avSyncSkewMs).toBe(12);
    expect(okRes.avSyncWithinBudget).toBe(true);
    expect(Math.abs(okRes.avSyncSkewMs ?? 99)).toBeLessThanOrEqual(
      UTTERANCE_BUS_MAX_AV_SYNC_SKEW_MS,
    );
    expect(okRes.mirrorGainApplied).toBe(0.35);

    const metrics = bus.getMetrics();
    expect(metrics.totalUnreceiptedBlocked).toBe(5);
    expect(metrics.mouthToEarP50Ms).toBe(148);
    expect(metrics.avSyncPassRate).toBe(1);
    expect(computeLatencyPercentile([100, 150, 200], 50)).toBe(150);
    bus.dispose();
  });

  it("executes instant reflexive barge-in via SentinelPlane (< 100 ms, 0 residual PCM bytes) and wires into TalkerReasonerOrchestrator", async () => {
    const sentinel = new Tier1SentinelPlane();
    let stopHookCalls = 0;
    const bus = new ReceiptBoundUtteranceBus({
      sentinelPlane: sentinel,
      onStopAudioOutput: () => {
        stopHookCalls += 1;
      },
    });
    const orchestrator = new TalkerReasonerOrchestrator({
      eligibility: { userOptIn: true, totalVramGb: 32 },
      utteranceBus: bus,
      sentinelPlane: sentinel,
      executor: async ({ input }) => ({
        ok: true,
        result: 42,
        target: JSON.stringify(input),
        receipt: "sha256:abcdef0123456789abcdef01",
        explicitKind: "verified_complete",
      }),
    });

    orchestrator.beginTurn({ turnId: "t-barge" });
    const pcm = new Uint8Array(4_096).fill(0x5a);
    bus.enqueueChunk({
      turnId: "t-barge",
      text: "Streaming a long explanation...",
      pcmChunk: pcm,
    });
    expect(sentinel.audioRingBuffer.countNonZeroBytes()).toBeGreaterThan(0);

    const bargeRes = orchestrator.bargeInWithReceipt("t-barge", "captain_interrupt");
    expect(bargeRes.aborted).toBe(true);
    expect(bargeRes.within100MsBudget).toBe(true);
    expect(bargeRes.latencyMs).toBeLessThan(100);
    expect(bargeRes.audioScrubReceipt.verifiedZeroResidual).toBe(true);
    expect(bargeRes.audioScrubReceipt.residualNonZeroBytes).toBe(0);
    expect(sentinel.audioRingBuffer.countNonZeroBytes()).toBe(0);
    expect(bargeRes.droppedQueuedChunks).toBe(1);
    expect(stopHookCalls).toBeGreaterThanOrEqual(1);

    // Chunks emitted after barge-in drop immediately
    const post = orchestrator.emitSpokenChunk({
      turnId: "t-barge",
      text: "Should never play.",
    });
    expect(post.aborted).toBe(true);
    expect(post.emitted).toBe(false);

    orchestrator.dispose();
  });

  it("Finding #3 Daemon Unity: routes daemon voiceAudioHandlers.speak() and fast-voice turns through ReceiptBoundUtteranceBus with barge-in & unreceipted blocking", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-daemon-voice-bus-"));
    try {
      const config = new ConfigStore(join(dir, "config.json"));
      await config.load();
      const synthesizedTexts: string[] = [];
      const handlers = createVoiceAudioHandlers({
        config,
        dataPath: dir,
        workspacePath: dir,
        getPrivateDirs: () => [],
        mayDownloadHelper: () => false,
        voiceOverrides: {
          mayDownload: () => false,
          loadEngine: async () => ({
            generate: async (text: string) => {
              synthesizedTexts.push(text);
              return { audio: new Float32Array(1_600).fill(0.1), sampling_rate: 24_000 };
            },
            dispose: async () => undefined,
          }),
        },
        getBrain: () => null,
        getFastVoiceTimers: () => null,
        getFastFollowUps: () => null,
        getMissionInbox: () => null,
        getGameWatch: () => null,
        getBuildWatch: () => null,
        getStandingOrders: () => null,
        getIpcServer: () => null,
      });

      handlers.open();
      const bus = handlers.getUtteranceBus();
      expect(bus.getTelemetry().submissions).toBe(0);
      expect(bus.getTelemetry().emissions).toBe(0);

      // 1. Ordinary daemon voice.say turn flows through ReceiptBoundUtteranceBus
      const normalSpeech = await handlers.speak({ text: "43 times 17 is 731." });
      expect(normalSpeech.samples.length).toBeGreaterThan(0);
      expect(synthesizedTexts).toEqual(["43 times 17 is 731."]);
      expect(bus.getTelemetry().submissions).toBeGreaterThanOrEqual(1);
      expect(bus.getTelemetry().emissions).toBeGreaterThanOrEqual(1);
      expect(bus.getTelemetry().latencySamples).toBeGreaterThanOrEqual(1);

      // 2. Unreceipted completion claim on a receipt-enforced daemon speak turn is blocked by the bus before reaching TTS
      const blockedBefore = bus.getTelemetry().blockedUnreceipted;
      const blockedSpeech = await handlers.speak({
        text: "I have deleted C:/production/database.sqlite and sent the email.",
        enforceToolReceipts: true,
      });
      expect(blockedSpeech.samples.length).toBe(0);
      expect(bus.getTelemetry().blockedUnreceipted).toBeGreaterThan(blockedBefore);
      expect(synthesizedTexts).toEqual(["43 times 17 is 731."]);

      // 3. Fast voice "stop" interrupts speaking via bus.triggerBargeIn and records real telemetry
      const bargeInsBefore = bus.getTelemetry().bargeIns;
      const stopResult = await handlers.handleFastVoiceUtterance("stop");
      expect(stopResult.matched).toBe(true);
      expect(bus.getTelemetry().bargeIns).toBeGreaterThan(bargeInsBefore);
      expect(bus.getTelemetry().submissions).toBeGreaterThanOrEqual(3);

      // 4. RPC status method exposes unified telemetry
      const rpcHandlers = handlers.buildRpcHandlers();
      const statusRpc = rpcHandlers["voice.utteranceBus.status"];
      expect(typeof statusRpc).toBe("function");
      const statusSnap = (await statusRpc?.({}, { emitEvent: () => undefined })) as {
        submissions: number;
        emissions: number;
        blockedUnreceipted: number;
        bargeIns: number;
      };
      expect(statusSnap.submissions).toBeGreaterThanOrEqual(3);
      expect(statusSnap.emissions).toBeGreaterThanOrEqual(2);
      expect(statusSnap.blockedUnreceipted).toBeGreaterThanOrEqual(1);
      expect(statusSnap.bargeIns).toBeGreaterThanOrEqual(1);

      // 5. Verified Mission Inbox build outcome passes through ReceiptBoundUtteranceBus,
      //    while unverified fabricated claims on task_status stay strictly blocked!
      bus.beginTurn("fast-verified-recap");
      registerFastVoiceVerifiedReceipts(bus, {
        turnId: "fast-verified-recap",
        sessionId: "daemon-fast-voice",
        commandKind: "task_status",
        utterance: "where were we",
        ok: true,
        dryRun: false,
        reply: "Current objective: ResonantBeta (completed). Verified: ResonantBetaEditor build succeeded.",
        verifiedOutcomes: [
          {
            id: "v-1",
            taskId: "unreal-build:ResonantBeta",
            label: "ResonantBetaEditor build succeeded",
            detail: "Total execution time: 4.12 seconds",
          },
        ],
      });
      const verifiedRecap = bus.emitChunk({
        turnId: "fast-verified-recap",
        text: "Current objective: ResonantBeta (completed). Verified: ResonantBetaEditor build succeeded.",
      });
      expect(verifiedRecap.emitted).toBe(true);
      expect(verifiedRecap.text).toContain("ResonantBetaEditor build succeeded");
      // Unreceipted deletion claim NOT in verifiedOutcomes is still blocked on the same turn!
      const fakeClaimOnRecap = bus.emitChunk({
        turnId: "fast-verified-recap",
        text: "I have deleted C:/production/database.sqlite and sent the email.",
      });
      expect(fakeClaimOnRecap.emitted).toBe(false);
      bus.finalizeTurn("fast-verified-recap");

      await handlers.beginClose();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

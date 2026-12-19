import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NullEngine } from "@babylonjs/core/Engines/nullEngine";
import { ShaderStore } from "@babylonjs/core/Engines/shaderStore";
import { MaterialPluginEvent } from "@babylonjs/core/Materials/materialPluginEvent";
import { ShaderLanguage } from "@babylonjs/core/Materials/shaderLanguage";
import { StandardMaterial } from "@babylonjs/core/Materials/standardMaterial";
import { UniformBuffer } from "@babylonjs/core/Materials/uniformBuffer";
import { Scene } from "@babylonjs/core/scene";
import "@babylonjs/core/ShadersWGSL/default.vertex";
import "@babylonjs/core/ShadersWGSL/default.fragment";
import { ConfigSchema, ConfigStore } from "../src/core/config.ts";
import { ReceiptBoundUtteranceBus } from "../src/core/receiptUtteranceBus.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import {
  findFirstAudibleSampleIndex,
  hasAudiblePcmSamples,
  Speaker,
  type SpeakerAudioOnsetEvent,
} from "../src/core/voice/speaker.ts";
import { StreamingVoiceCascade } from "../src/core/voice/streamingVoiceCascade.ts";
import { createVoiceAudioHandlers } from "../src/daemon/handlers/voiceAudioHandlers.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import {
  CortanaHologramPlugin,
  CORTANA_FOOT_RING_FRAGMENT_WGSL,
  CORTANA_FOOT_RING_VERTEX_WGSL,
  DEFAULT_CORTANA_HOLOGRAM_OPTIONS,
  registerHologramWgslShaders,
  resolveMtoonMaterialConfig,
  VrmMtoonMaterialPlugin,
  VRM_MTOON_FRAGMENT_WGSL,
  VRM_MTOON_VERTEX_WGSL,
} from "../src/renderer/src/hologramShader.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
});

function makeAudibleSineWave(sampleRate = 16_000, durationSec = 0.08, freqHz = 320): Float32Array {
  const len = Math.max(1, Math.round(sampleRate * durationSec));
  const out = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * 0.25;
  }
  return out;
}

function makeDelayedBackend(options: {
  delayMs: number;
  samplesFactory?: () => Float32Array;
  shouldFail?: boolean;
  sampleRate?: number;
}): VoiceBackend {
  const sampleRate = options.sampleRate ?? 16_000;
  const synthesizeImpl = async (): Promise<{ samples: Float32Array; sampleRate: number }> => {
    await new Promise<void>((r) => setTimeout(r, options.delayMs));
    if (options.shouldFail) {
      throw new Error("Simulated TTS synthesis failure");
    }
    return {
      samples: options.samplesFactory ? options.samplesFactory() : makeAudibleSineWave(sampleRate),
      sampleRate,
    };
  };
  return {
    kind: "onnx-cpu",
    label: "Delayed Test Voice",
    supports: () => true,
    warm: async () => undefined,
    synthesize: synthesizeImpl,
    async *synthesizeStream(text: string) {
      const res = await synthesizeImpl();
      yield {
        chunkIndex: 0,
        text,
        samples: res.samples,
        sampleRate: res.sampleRate,
      };
    },
    rest: async () => undefined,
    dispose: async () => undefined,
  };
}

async function listTsFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listTsFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

describe("Wave B Track 2 — P1 Accurate First-Audible-Response Voice Measurements & P2 WebGPU/WGSL Shaders", () => {
  it("separates textDispatchedAtMs from real firstAudioOutAtMs with 120 ms TTS synthesis delay and leaves firstAudioOutAtMs null on pre-audio barge-in, mute, silence, and TTS failure", async () => {
    const bus = new ReceiptBoundUtteranceBus();

    // 1. Direct Speaker + ReceiptBoundUtteranceBus with real 120 ms TTS synthesis delay
    const onsets: SpeakerAudioOnsetEvent[] = [];
    const speaker = new Speaker({
      backend: makeDelayedBackend({ delayMs: 120 }),
      language: "en",
      onAudio: () => undefined,
      onFirstAudioFrame: (event) => {
        onsets.push(event);
        if (event.turnId) {
          bus.recordFirstAudioOut(event.turnId, event.audioOutAtMs, {
            chunkId: event.chunkId,
            sampleRate: event.sampleRate,
            sampleCount: event.sampleCount,
            leadingSilenceMs: event.leadingSilenceMs,
            hasAudibleAudio: true,
            source: event.source,
          });
        }
      },
      onError: () => undefined,
    });

    const speechEndedAt = performance.now();
    const turnId = "turn-delayed-120ms";
    bus.beginTurn(turnId, {
      speechInputEndedAtMs: speechEndedAt,
      turnCommittedAtMs: speechEndedAt + 2,
      firstLlmTokenAtMs: speechEndedAt + 5,
    });
    const decision = bus.emitChunk({
      turnId,
      text: "Hello Captain, standing by.",
      speechInputEndedAtMs: speechEndedAt,
      textDispatchedAtMs: performance.now(),
    });

    // Strict honesty invariant: right after emitChunk(), text is dispatched, NOT audible yet!
    expect(decision.emitted).toBe(true);
    expect(decision.textDispatchedAtMs).not.toBeNull();
    expect(decision.textDispatchLatencyMs).not.toBeNull();
    expect(decision.textDispatchLatencyMs ?? 999).toBeLessThan(60);
    expect(decision.firstAudioOutAtMs).toBeNull();
    expect(decision.firstAudibleLatencyMs).toBeNull();
    expect(decision.mouthToEarMs).toBeNull();
    expect(bus.getMetrics().firstAudibleCount).toBe(0);
    expect(bus.getMetrics().mouthToEarCount).toBe(0);
    expect(bus.getMetrics().textDispatchCount).toBe(1);
    expect(bus.getTurnMilestones(turnId)?.firstAudioOutAtMs).toBeNull();
    expect(bus.getTurnMilestones(turnId)?.firstAudibleLatencyMs).toBeNull();

    // Hand verified text to Speaker -> real 120 ms synthesis runs -> onFirstAudioFrame fires!
    speaker.beginReply("r1", { turnId });
    speaker.push(`${decision.text}\n`, { turnId });
    speaker.end();
    await vi.waitFor(() => expect(onsets).toHaveLength(1), { timeout: 2_000 });

    const milestones = bus.getTurnMilestones(turnId);
    expect(milestones).not.toBeNull();
    expect(milestones?.speechInputEndedAtMs).toBe(speechEndedAt);
    expect(milestones?.turnCommittedAtMs).toBe(speechEndedAt + 2);
    expect(milestones?.firstLlmTokenAtMs).toBe(speechEndedAt + 5);
    expect(milestones?.verificationReleasedAtMs).not.toBeNull();
    expect(milestones?.textDispatchedAtMs).not.toBeNull();
    expect(milestones?.firstAudioOutAtMs).not.toBeNull();
    expect(milestones?.hasFirstAudioOut).toBe(true);
    expect(milestones?.abortedBeforeFirstAudio).toBe(false);
    // Real first-audible latency MUST reflect the >= 120 ms TTS synthesis delay (not ~0 ms text dispatch!)
    expect(milestones?.firstAudibleLatencyMs ?? 0).toBeGreaterThanOrEqual(110);
    expect((milestones?.firstAudioOutAtMs ?? 0) - (milestones?.textDispatchedAtMs ?? 0)).toBeGreaterThanOrEqual(105);
    expect(bus.getMetrics().firstAudibleCount).toBe(1);
    expect(bus.getMetrics().firstAudibleP50Ms ?? 0).toBeGreaterThanOrEqual(110);

    // 2. Leading silence offset is reflected in firstAudibleSampleIndex & leadingSilenceMs
    const padded = new Float32Array(480 + 800);
    padded.fill(0.25, 480);
    expect(findFirstAudibleSampleIndex(padded)).toBe(480);
    expect(hasAudiblePcmSamples(padded)).toBe(true);
    expect(hasAudiblePcmSamples(new Float32Array(1_600))).toBe(false);

    const clockMs = 5_000;
    const paddedOnsets: SpeakerAudioOnsetEvent[] = [];
    const paddedSpeaker = new Speaker({
      backend: makeDelayedBackend({ delayMs: 5, samplesFactory: () => padded }),
      language: "en",
      audioOnsetNowMs: () => clockMs,
      onAudio: () => undefined,
      onFirstAudioFrame: (ev) => paddedOnsets.push(ev),
      onError: () => undefined,
    });
    paddedSpeaker.say("Testing leading silence offset.", { turnId: "turn-padded" });
    await vi.waitFor(() => expect(paddedOnsets).toHaveLength(1), { timeout: 2_000 });
    expect(paddedOnsets[0]?.firstAudibleSampleIndex).toBe(480);
    expect(paddedOnsets[0]?.leadingSilenceMs).toBe(30);
    expect(paddedOnsets[0]?.audioOutAtMs).toBe(5_030);

    // 3. Silent PCM output NEVER triggers onFirstAudioFrame or stamps firstAudioOutAtMs
    const silentOnsets: SpeakerAudioOnsetEvent[] = [];
    const silentSpeaker = new Speaker({
      backend: makeDelayedBackend({ delayMs: 15, samplesFactory: () => new Float32Array(1_600) }),
      language: "en",
      onAudio: () => undefined,
      onFirstAudioFrame: (ev) => silentOnsets.push(ev),
      onError: () => undefined,
    });
    bus.beginTurn("turn-silent", { speechInputEndedAtMs: performance.now() });
    bus.emitChunk({ turnId: "turn-silent", text: "Silent synthesis test." });
    silentSpeaker.say("Silent synthesis test.", { turnId: "turn-silent" });
    await vi.waitFor(() => expect(silentSpeaker.quiet).toBe(true), { timeout: 2_000 });
    expect(silentOnsets).toHaveLength(0);
    expect(bus.getTurnMilestones("turn-silent")?.firstAudioOutAtMs).toBeNull();
    expect(bus.getTurnMilestones("turn-silent")?.firstAudibleLatencyMs).toBeNull();
    expect(bus.getMetrics().firstAudibleCount).toBe(1); // unchanged!

    // 4. Failed TTS synthesis leaves firstAudioOutAtMs === null
    const errors: string[] = [];
    const failSpeaker = new Speaker({
      backend: makeDelayedBackend({ delayMs: 15, shouldFail: true }),
      language: "en",
      onAudio: () => undefined,
      onFirstAudioFrame: (ev) => {
        if (ev.turnId) bus.recordFirstAudioOut(ev.turnId, ev.audioOutAtMs);
      },
      onError: (m) => errors.push(m),
    });
    bus.beginTurn("turn-failed", { speechInputEndedAtMs: performance.now() });
    bus.emitChunk({ turnId: "turn-failed", text: "Failure synthesis test." });
    failSpeaker.say("Failure synthesis test.", { turnId: "turn-failed" });
    await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 2_000 });
    expect(bus.getTurnMilestones("turn-failed")?.firstAudioOutAtMs).toBeNull();
    expect(bus.getTurnMilestones("turn-failed")?.firstAudibleLatencyMs).toBeNull();
    expect(bus.getMetrics().firstAudibleCount).toBe(1);

    // 5. Pre-audio barge-in BEFORE 180 ms TTS finishes leaves firstAudioOutAtMs === null!
    const bargeTurnId = "turn-pre-audio-barge";
    const bargeSpeaker = new Speaker({
      backend: makeDelayedBackend({ delayMs: 180 }),
      language: "en",
      onAudio: () => undefined,
      onFirstAudioFrame: (ev) => {
        if (ev.turnId) bus.recordFirstAudioOut(ev.turnId, ev.audioOutAtMs);
      },
      onError: () => undefined,
    });
    bus.beginTurn(bargeTurnId, { speechInputEndedAtMs: performance.now() });
    bus.emitChunk({ turnId: bargeTurnId, text: "This will be barged in before audio plays." });
    bargeSpeaker.say("This will be barged in before audio plays.", { turnId: bargeTurnId });
    await new Promise<void>((r) => setTimeout(r, 40));
    bargeSpeaker.stop();
    const bargeRes = bus.bargeIn(bargeTurnId, "user_barge_in");
    expect(bargeRes.aborted).toBe(true);
    // Even if a stale callback tried to record audio after abort, bus refuses fail-closed!
    expect(bus.recordFirstAudioOut(bargeTurnId, performance.now())).toBeNull();
    await new Promise<void>((r) => setTimeout(r, 200));
    const bargeMilestones = bus.getTurnMilestones(bargeTurnId);
    expect(bargeMilestones?.firstAudioOutAtMs).toBeNull();
    expect(bargeMilestones?.firstAudibleLatencyMs).toBeNull();
    expect(bargeMilestones?.abortedBeforeFirstAudio).toBe(true);
    expect(bus.getMetrics().firstAudibleCount).toBe(1);
    expect(bus.getMetrics().preAudioBargeInCount).toBeGreaterThanOrEqual(1);

    // 6. Muted turn leaves firstAudioOutAtMs === null
    bus.beginTurn("turn-muted", { speechInputEndedAtMs: performance.now(), muted: true });
    bus.emitChunk({ turnId: "turn-muted", text: "Muted reply." });
    expect(bus.recordFirstAudioOut("turn-muted", performance.now())).toBeNull();
    expect(bus.getTurnMilestones("turn-muted")?.firstAudioOutAtMs).toBeNull();
    expect(bus.getMetrics().firstAudibleCount).toBe(1);

    // 7. Regression: Speaker.emitAudioChunk MUST NOT fire onFirstAudioFrame when onAudio synchronously calls stop()
    let syncCancelFirstFired = false;
    const syncCancelTurnId = "turn-sync-cancel";
    const syncCancelSpeaker = new Speaker({
      backend: makeDelayedBackend({ delayMs: 20 }),
      language: "en",
      onAudio: () => {
        syncCancelSpeaker.stop();
      },
      onFirstAudioFrame: (ev) => {
        syncCancelFirstFired = true;
        if (ev.turnId) bus.recordFirstAudioOut(ev.turnId, ev.audioOutAtMs);
      },
      onError: () => undefined,
    });
    bus.beginTurn(syncCancelTurnId, { speechInputEndedAtMs: performance.now() });
    bus.emitChunk({ turnId: syncCancelTurnId, text: "Cancelled synchronously in onAudio." });
    syncCancelSpeaker.say("Cancelled synchronously in onAudio.", { turnId: syncCancelTurnId });
    await new Promise<void>((r) => setTimeout(r, 80));
    expect(syncCancelFirstFired).toBe(false);
    expect(bus.getTurnMilestones(syncCancelTurnId)?.firstAudioOutAtMs).toBeNull();
    expect(bus.getMetrics().firstAudibleCount).toBe(1);

    // 8. Regression: Real renderer playback_start_ack refines an earlier first_audio_frame in-place without double-counting
    const refineTurnId = "turn-ack-refine";
    const refineT0 = performance.now();
    bus.beginTurn(refineTurnId, { speechInputEndedAtMs: refineT0 });
    bus.emitChunk({ turnId: refineTurnId, text: "Ack refinement check.", speechInputEndedAtMs: refineT0 });
    bus.recordFirstAudioOut(refineTurnId, refineT0 + 130, { source: "first_audio_frame" });
    expect(bus.getMetrics().firstAudibleCount).toBe(2);
    expect(bus.getTurnMilestones(refineTurnId)?.firstAudibleLatencyMs).toBeCloseTo(130, 1);
    bus.recordFirstAudioOut(refineTurnId, refineT0 + 148, { source: "playback_start_ack" });
    expect(bus.getMetrics().firstAudibleCount).toBe(2); // NEVER double-counted!
    expect(bus.getTurnMilestones(refineTurnId)?.firstAudibleLatencyMs).toBeCloseTo(148, 1);
    expect(bus.getTelemetry().lastFirstAudibleLatencyMs).toBeCloseTo(148, 1);

    // 9. Blocked unreceipted emitChunk turn (emittedChunkCount === 0 && textDispatchedAtMs === null) still fails closed
    const blockBus = new ReceiptBoundUtteranceBus({ unreceiptedPolicy: "block" });
    try {
      blockBus.beginTurn("turn-blocked", { speechInputEndedAtMs: performance.now() });
      const blockedDec = blockBus.emitChunk({
        turnId: "turn-blocked",
        text: "I added that to your calendar.",
      });
      expect(blockedDec.emitted).toBe(false);
      expect(blockBus.recordFirstAudioOut("turn-blocked", performance.now())).toBeNull();
      expect(blockBus.getTurnMilestones("turn-blocked")?.firstAudioOutAtMs).toBeNull();
      expect(blockBus.getMetrics().firstAudibleCount).toBe(0);
    } finally {
      blockBus.dispose();
    }

    bus.dispose();
  });

  it("measures real >= 120 ms first-audible latency on VoiceController, StreamingVoiceCascade, and daemon voiceAudioHandlers — with null on pre-audio barge-in and mute", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-p1-voice-first-audible-"));
    tempDirs.push(dir);
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      voice: {
        ...ConfigSchema.parse({}).voice,
        needsName: false,
        alwaysListening: false,
        speak: "always",
      },
    });

    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () => null,
      sendToWindow: () => undefined,
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      createBackendOverride: () => makeDelayedBackend({ delayMs: 120 }),
    });

    try {
      await controller.createVoice();
      const bus = controller.getUtteranceBus();

      // Turn 1: Normal spoken Brain reply with 120 ms TTS synthesis delay
      controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      controller.onBrainEvent({ type: "text", delta: "Standing by for your next command." });
      controller.onBrainEvent({ type: "status", state: "idle" });

      // IMMEDIATELY after text dispatch, TTS hasn't produced audio yet -> 0 first-audible samples!
      const immediate = controller.getUtteranceBusTelemetry();
      expect(immediate.emissions).toBe(1);
      expect(immediate.textDispatchSamples).toBe(1);
      expect(immediate.firstAudibleSamples).toBe(0);
      expect(immediate.latencySamples).toBe(0);
      expect(immediate.p50Ms).toBeNull();

      // Wait for real 120 ms TTS synthesis to emit first audible PCM frame!
      await vi.waitFor(
        () => expect(controller.getUtteranceBusTelemetry().firstAudibleSamples).toBe(1),
        { timeout: 2_000 },
      );
      const afterAudio = controller.getUtteranceBusTelemetry();
      expect(afterAudio.firstAudibleP50Ms ?? 0).toBeGreaterThanOrEqual(110);
      expect(afterAudio.p50Ms ?? 0).toBeGreaterThanOrEqual(110);
      expect(afterAudio.lastTextDispatchLatencyMs ?? 999).toBeLessThan(60);

      // Turn 2: Pre-audio barge-in cancels BEFORE 120 ms TTS finishes -> firstAudioOutAtMs stays null!
      controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      controller.onBrainEvent({ type: "text", delta: "Starting a second response that gets interrupted." });
      controller.onBrainEvent({ type: "status", state: "idle" });
      await new Promise<void>((r) => setTimeout(r, 30));
      controller.stopSpeaking({ bargeInReason: "user_barge_in" });
      await new Promise<void>((r) => setTimeout(r, 180));
      const afterBarge = controller.getUtteranceBusTelemetry();
      expect(afterBarge.firstAudibleSamples).toBe(1); // Turn 2 NEVER counted!
      expect(afterBarge.preAudioBargeIns).toBeGreaterThanOrEqual(1);
      const recent = bus.getRecentTurnMilestones(2);
      const bargedTurn = recent[recent.length - 1];
      expect(bargedTurn?.firstAudioOutAtMs).toBeNull();
      expect(bargedTurn?.firstAudibleLatencyMs).toBeNull();
      expect(bargedTurn?.abortedBeforeFirstAudio).toBe(true);

      // Turn 3: Muted voice produces zero audible latency samples
      controller.setMuted({ voice: true });
      controller.onBrainEvent({ type: "status", state: "thinking", spoken: true, initiated: false });
      controller.onBrainEvent({ type: "text", delta: "Muted turn should never count as audible." });
      controller.onBrainEvent({ type: "status", state: "idle" });
      await new Promise<void>((r) => setTimeout(r, 160));
      expect(controller.getUtteranceBusTelemetry().firstAudibleSamples).toBe(1);
    } finally {
      await controller.dispose();
    }

    // StreamingVoiceCascade direct honesty test (120 ms TTS delay vs pre-audio abort)
    const cascadeBus = new ReceiptBoundUtteranceBus();
    const cascade = new StreamingVoiceCascade({
      moonshine: { decodeWindow: async () => "check status" },
      ttsBackend: makeDelayedBackend({ delayMs: 120 }),
    });
    try {
      const tEnd = performance.now();
      cascadeBus.beginTurn("cascade-1", { speechInputEndedAtMs: tEnd });
      cascadeBus.emitChunk({ turnId: "cascade-1", text: "All systems green.", speechInputEndedAtMs: tEnd });
      const res = await cascade.streamReplyToSpeech(["All systems green."], {
        turnId: "cascade-1",
        speechInputEndedAtMs: tEnd,
        utteranceBus: cascadeBus,
      });
      expect(res.firstAudioOutAtMs).not.toBeNull();
      expect(res.firstAudibleLatencyMs ?? 0).toBeGreaterThanOrEqual(110);
      expect(cascade.getLatencyReport().firstAudibleLatencyMs ?? 0).toBeGreaterThanOrEqual(110);
      expect(cascadeBus.getTurnMilestones("cascade-1")?.firstAudibleLatencyMs ?? 0).toBeGreaterThanOrEqual(110);

      // Regression: StreamingVoiceCascade.streamReplyToSpeech with utteranceBus WITHOUT prior emitChunk()
      // MUST still record both textDispatchedAtMs and real firstAudioOutAtMs on utteranceBus!
      const directBus = new ReceiptBoundUtteranceBus();
      try {
        const tDirectEnd = performance.now();
        const directRes = await cascade.streamReplyToSpeech(["Hello from streaming cascade!"], {
          turnId: "cascade-direct-bus",
          speechInputEndedAtMs: tDirectEnd,
          utteranceBus: directBus,
        });
        expect(directRes.firstAudioOutAtMs).not.toBeNull();
        expect(directRes.firstAudibleLatencyMs ?? 0).toBeGreaterThanOrEqual(110);
        const directMilestones = directBus.getTurnMilestones("cascade-direct-bus");
        expect(directMilestones?.textDispatchedAtMs).not.toBeNull();
        expect(directMilestones?.firstAudioOutAtMs).not.toBeNull();
        expect(directMilestones?.firstAudibleLatencyMs ?? 0).toBeGreaterThanOrEqual(110);
        expect(directBus.getMetrics().firstAudibleCount).toBe(1);
        expect(directBus.getMetrics().textDispatchCount).toBe(1);
        expect(directBus.getMetrics().textDispatchP50Ms ?? 999).toBeLessThan(60);
      } finally {
        directBus.dispose();
      }

      // Pre-audio abort on StreamingVoiceCascade leaves firstAudioOutAtMs === null
      const abortCtrl = new AbortController();
      setTimeout(() => abortCtrl.abort(), 30);
      const abortedRes = await cascade.streamReplyToSpeech(["Aborted before audio plays."], {
        signal: abortCtrl.signal,
        speechInputEndedAtMs: performance.now(),
      });
      expect(abortedRes.abortedByBargeIn).toBe(true);
      expect(abortedRes.firstAudioOutAtMs).toBeNull();
      expect(abortedRes.firstAudibleLatencyMs).toBeNull();
      expect(cascade.getLatencyReport().firstAudioOutAtMs).toBeNull();
      expect(cascade.getLatencyReport().firstAudibleLatencyMs).toBeNull();
    } finally {
      await cascade.dispose();
      cascadeBus.dispose();
    }

    // Daemon voiceAudioHandlers.speak() measures real 120 ms TTS latency & rejects silent PCM
    let returnSilent = false;
    const handlers = createVoiceAudioHandlers({
      config,
      dataPath: dir,
      workspacePath: dir,
      getPrivateDirs: () => [],
      mayDownloadHelper: () => false,
      voiceOverrides: {
        mayDownload: () => false,
        loadEngine: async () => ({
          generate: async () => {
            await new Promise<void>((r) => setTimeout(r, 120));
            return {
              audio: returnSilent ? new Float32Array(1_600) : makeAudibleSineWave(24_000, 0.05),
              sampling_rate: 24_000,
            };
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
    try {
      await handlers.speak({ text: "Delayed daemon TTS check." });
      const dTel = handlers.getUtteranceBusTelemetry();
      expect(dTel.firstAudibleSamples).toBe(1);
      expect(dTel.firstAudibleP50Ms ?? 0).toBeGreaterThanOrEqual(110);

      returnSilent = true;
      await handlers.speak({ text: "Silent daemon TTS check." });
      expect(handlers.getUtteranceBusTelemetry().firstAudibleSamples).toBe(1);
    } finally {
      await handlers.beginClose();
    }
  });

  it("audits every MaterialPluginBase under src/renderer/src/ for real Babylon v9 WGSL + GLSL compatibility and exercises MaterialPluginManager WGSL UBO synthesis", async () => {
    // 1. Static audit: EVERY MaterialPluginBase subclass under src/renderer/src/ MUST check shaderLanguage!
    const rendererSrcDir = join(import.meta.dirname, "../src/renderer/src");
    const files = await listTsFiles(rendererSrcDir);
    const pluginFiles: string[] = [];
    for (const file of files) {
      const src = await readFile(file, "utf8");
      if (/extends\s+MaterialPluginBase\b/.test(src)) {
        pluginFiles.push(file);
        // Never allow unconditional `isCompatible(): boolean { return true; }`
        expect(src, `${file}: unconditional isCompatible()`).not.toMatch(
          /override\s+isCompatible\s*\(\s*\)\s*:\s*boolean\s*\{\s*return\s+true;/,
        );
        expect(src, `${file}: ShaderLanguage import`).toContain("ShaderLanguage");
        expect(src, `${file}: ShaderLanguage.WGSL branch`).toContain("ShaderLanguage.WGSL");
      }
    }
    expect(pluginFiles.length).toBeGreaterThanOrEqual(1);

    // 2. Runtime Babylon MaterialPluginManager PrepareUniformBuffer synthesis on WGSL StandardMaterial!
    const engine = new NullEngine();
    const scene = new Scene(engine);
    try {
      const wgslMat = new StandardMaterial("WGSL_PluginMgr_Test", scene);
      Object.defineProperty(wgslMat, "shaderLanguage", {
        value: ShaderLanguage.WGSL,
        configurable: true,
      });
      const mtoon = new VrmMtoonMaterialPlugin(
        wgslMat,
        resolveMtoonMaterialConfig({ name: "Mat_Face" }),
      );
      const holo = new CortanaHologramPlugin(wgslMat, DEFAULT_CORTANA_HOLOGRAM_OPTIONS);
      holo.setEnabled(true);

      expect(mtoon.isCompatible(ShaderLanguage.WGSL)).toBe(true);
      expect(holo.isCompatible(ShaderLanguage.WGSL)).toBe(true);
      expect(mtoon.isCompatible(42 as ShaderLanguage)).toBe(false);
      expect(holo.isCompatible(42 as ShaderLanguage)).toBe(false);

      const ubo = new UniformBuffer(engine);
      const mgr = wgslMat.pluginManager as unknown as {
        _handlePluginEvent(id: number, info: { ubo: UniformBuffer }): void;
        _injectCustomCode(
          eventData: { indexParameters?: unknown },
          existingCallback?: (shaderType: string, code: string) => string,
        ): (shaderType: string, code: string) => string;
        _uboDeclaration: string;
        _fragmentDeclaration: string;
        _vertexDeclaration: string;
      };
      mgr._handlePluginEvent(MaterialPluginEvent.PrepareUniformBuffer, { ubo });

      // MaterialPluginManager synthesizes WGSL UBO declarations (`uniform <name>: vec4f;`)
      expect(mgr._uboDeclaration).toContain("uniform uMtoonShadeColor: vec4f;");
      expect(mgr._uboDeclaration).toContain("uniform uHoloTint: vec4f;");
      // Zero GLSL `uniform vec4` declarations leak into WGSL fragment or vertex declarations!
      expect(mgr._fragmentDeclaration).not.toMatch(/uniform\s+vec[234]/);
      expect(mgr._vertexDeclaration).not.toMatch(/uniform\s+vec[234]/);

      // Run Babylon's actual `_injectCustomCode` on real `defaultVertexShader` & `defaultPixelShader` WGSL templates!
      const inject = mgr._injectCustomCode({});
      const baseVertWgsl = ShaderStore.ShadersStoreWGSL["defaultVertexShader"] ?? "";
      const baseFragWgsl = ShaderStore.ShadersStoreWGSL["defaultPixelShader"] ?? "";
      expect(baseVertWgsl.length).toBeGreaterThan(200);
      expect(baseFragWgsl.length).toBeGreaterThan(200);
      const injectedVert = inject("vertex", baseVertWgsl);
      const injectedFrag = inject("fragment", baseFragWgsl);
      expect(injectedVert).toContain("varying vMtoonUV: vec2f;");
      expect(injectedVert).toContain("vertexOutputs.vMtoonUV = uvUpdated;");
      expect(injectedFrag).toContain("uniforms.uMtoonShadeColor.rgb");
      expect(injectedFrag).toContain("uniforms.uHoloTint.rgb");
      expect(injectedFrag).not.toMatch(/\buniform\s+vec[234]\b/);
      expect(injectedFrag).not.toMatch(/\bvarying\s+vec[234]\b/);
      expect(injectedFrag).not.toContain("texture2D(");
      expect(injectedFrag).not.toContain("gl_FragColor");

      // Attaching plugins to an unsupported shader language throws fail-closed in MaterialPluginManager!
      const badLangMat = new StandardMaterial("Unsupported_Lang_Mat", scene);
      Object.defineProperty(badLangMat, "shaderLanguage", {
        value: 99 as ShaderLanguage,
        configurable: true,
      });
      expect(
        () => new VrmMtoonMaterialPlugin(badLangMat, resolveMtoonMaterialConfig({ name: "Mat_Bad" })),
      ).toThrow();
      expect(
        () => new CortanaHologramPlugin(badLangMat, DEFAULT_CORTANA_HOLOGRAM_OPTIONS),
      ).toThrow();
      badLangMat.dispose();
      ubo.dispose();

      // 3. Process ALL 4 standalone WGSL shaders AND both MaterialPluginBase plugins through
      // real Babylon v9 `ShaderProcessor.Initialize/Process/Finalize` + `WebGPUShaderProcessorWGSL`!
      const { WebGPUShaderProcessorWGSL } = (await import(
        "@babylonjs/core/Engines/WebGPU/webgpuShaderProcessorsWGSL"
      )) as unknown as {
        WebGPUShaderProcessorWGSL: new () => unknown;
      };
      const { WebGPUShaderProcessingContext } = (await import(
        "@babylonjs/core/Engines/WebGPU/webgpuShaderProcessingContext"
      )) as unknown as {
        WebGPUShaderProcessingContext: new (lang: ShaderLanguage, pureMode: boolean) => {
          leftOverUniforms: Array<{ name: string; type: string }>;
          textureNames: string[];
          samplerNames: string[];
        };
      };
      const shaderProcessor = (await import(
        "@babylonjs/core/Engines/Processors/shaderProcessor"
      )) as unknown as {
        Initialize(opts: Record<string, unknown>): void;
        Process(
          source: string,
          opts: Record<string, unknown>,
          cb: (migrated: string) => void,
          eng: NullEngine,
        ): void;
        Finalize(
          vCode: string,
          fCode: string,
          opts: Record<string, unknown>,
        ): { vertexCode: string; fragmentCode: string };
      };

      const runWgslProcessor = async (
        vSrc: string,
        fSrc: string,
        defines: string[] = [],
      ): Promise<{
        vertexCode: string;
        fragmentCode: string;
        ctx: {
          leftOverUniforms: Array<{ name: string; type: string }>;
          textureNames: string[];
          samplerNames: string[];
        };
      }> => {
        const processor = new WebGPUShaderProcessorWGSL();
        const ctx = new WebGPUShaderProcessingContext(ShaderLanguage.WGSL, false);
        const baseOpts: Record<string, unknown> = {
          defines,
          indexParameters: {},
          isFragment: false,
          shouldUseHighPrecisionShader: true,
          supportsUniformBuffers: true,
          shadersRepository: "",
          includesShadersStore: ShaderStore.IncludesShadersStoreWGSL,
          processor,
          version: "2",
          platformName: "WEBGPU",
          processingContext: ctx,
          isNDCHalfZRange: true,
          useReverseDepthBuffer: false,
        };
        shaderProcessor.Initialize(baseOpts);
        const vOut = await new Promise<string>((resolve) =>
          shaderProcessor.Process(vSrc, { ...baseOpts, isFragment: false }, resolve, engine),
        );
        const fOut = await new Promise<string>((resolve) =>
          shaderProcessor.Process(fSrc, { ...baseOpts, isFragment: true }, resolve, engine),
        );
        const finalized = shaderProcessor.Finalize(vOut, fOut, baseOpts);
        return { ...finalized, ctx };
      };

      const assertValidProcessedWgsl = (
        label: string,
        res: { vertexCode: string; fragmentCode: string },
      ): void => {
        for (const [stage, code] of [
          ["vertex", res.vertexCode],
          ["fragment", res.fragmentCode],
        ] as const) {
          expect(code, `${label}:${stage} duplicate @group/@binding`).not.toMatch(
            /@group\(\d+\)\s*@binding\(\d+\)\s*@group/,
          );
          expect(code, `${label}:${stage} stray raw VertexInput`).not.toMatch(/\bstruct\s+VertexInput\b/);
          expect(code, `${label}:${stage} stray raw FragmentInput`).not.toMatch(
            /\bstruct\s+FragmentInput\b/,
          );
          expect(code, `${label}:${stage} GLSL uniform vec`).not.toMatch(/\buniform\s+vec[234]\b/);
          expect(code, `${label}:${stage} texture2D`).not.toContain("texture2D(");
          expect(code, `${label}:${stage} gl_FragColor`).not.toContain("gl_FragColor");
        }
        expect(res.vertexCode, `${label}:vertex main`).toMatch(
          /\bfn\s+main\s*\(\s*input\s*:\s*VertexInputs\s*\)/,
        );
        expect(res.fragmentCode, `${label}:fragment main`).toMatch(
          /\bfn\s+main\s*\(\s*input\s*:\s*FragmentInputs\s*\)/,
        );
      };

      // 3a. Standalone Cortana Foot-Ring WGSL pair
      const ringProcessed = await runWgslProcessor(
        CORTANA_FOOT_RING_VERTEX_WGSL,
        CORTANA_FOOT_RING_FRAGMENT_WGSL,
      );
      assertValidProcessedWgsl("CORTANA_FOOT_RING", ringProcessed);
      expect(ringProcessed.ctx.leftOverUniforms.map((u) => u.name)).toEqual([
        "worldViewProjection",
        "uTime",
        "uTintColor",
        "uIntensity",
      ]);

      // 3b. Standalone Single-Pass VRM MToon WGSL pair
      const mtoonProcessed = await runWgslProcessor(VRM_MTOON_VERTEX_WGSL, VRM_MTOON_FRAGMENT_WGSL);
      assertValidProcessedWgsl("VRM_MTOON", mtoonProcessed);
      expect(mtoonProcessed.ctx.leftOverUniforms.map((u) => u.name)).toEqual(
        expect.arrayContaining([
          "world",
          "view",
          "worldViewProjection",
          "cameraPosition",
          "uBaseColor",
          "uAlpha",
          "uAlphaCutoff",
          "uShadeColor",
          "uShadingParams",
          "uRimColor",
          "uRimParams",
          "uMatcapColor",
          "uEmissiveColor",
          "uLightDir",
          "uLightColor",
          "uAmbientColor",
        ]),
      );
      expect(mtoonProcessed.ctx.textureNames).toEqual(
        expect.arrayContaining(["uBaseTex", "uShadeTex", "uEmissiveTex", "uMatcapTex", "uRimTex"]),
      );
      expect(mtoonProcessed.ctx.samplerNames).toEqual(
        expect.arrayContaining([
          "uBaseTexSampler",
          "uShadeTexSampler",
          "uEmissiveTexSampler",
          "uMatcapTexSampler",
          "uRimTexSampler",
        ]),
      );

      // 3c. Both MaterialPluginBase plugins injected into Babylon default WGSL shaders + processed!
      const pluginProcessed = await runWgslProcessor(injectedVert, injectedFrag, [
        "#define VRM_MTOON",
        "#define VRM_MTOON_UV",
        "#define VRM_MTOON_SHADE_TEX",
        "#define VRM_MTOON_MATCAP_TEX",
        "#define VRM_MTOON_RIM_TEX",
        "#define VRM_MTOON_SHADING_SHIFT_TEX",
        "#define VRM_MTOON_UV_ANIM",
        "#define VRM_MTOON_EYE_PARALLAX",
        "#define CORTANA_HOLOGRAM",
      ]);
      assertValidProcessedWgsl("MATERIAL_PLUGINS_COMBINED", pluginProcessed);

      // 4. stageGraphicsBackend WebGPU opt-in verifies WGSL shaders cleanly
      const stageGfxUrl = pathToFileURL(
        join(import.meta.dirname, "../src/renderer/src/stageGraphicsBackend.ts"),
      ).href;
      const stageGfx = (await import(stageGfxUrl)) as {
        verifyRegisteredStageWgslShaders: () => boolean;
        createStageGraphicsEngine: (
          canvas: unknown,
          options: Record<string, unknown>,
        ) => Promise<{
          status: {
            activeBackend: string;
            wgslEnabled: boolean;
            fallbackTriggered: boolean;
          };
          detachListeners: () => void;
        }>;
      };
      expect(registerHologramWgslShaders()).toBe(true);
      expect(stageGfx.verifyRegisteredStageWgslShaders()).toBe(true);
      const webGpuRes = await stageGfx.createStageGraphicsEngine(
        {},
        {
          preferWebGpu: true,
          navigatorGpu: {
            requestAdapter: async () => ({
              name: "Mock WebGPU Adapter",
              isFallbackAdapter: false,
              limits: { maxTextureDimension2D: 8192 },
            }),
          },
          createWebGpuEngine: () => ({
            initAsync: async () => undefined,
            dispose: () => undefined,
          }),
        },
      );
      expect(webGpuRes.status.activeBackend).toBe("webgpu");
      expect(webGpuRes.status.wgslEnabled).toBe(true);
      expect(webGpuRes.status.fallbackTriggered).toBe(false);
      webGpuRes.detachListeners();
    } finally {
      scene.dispose();
      engine.dispose();
    }
  });
});

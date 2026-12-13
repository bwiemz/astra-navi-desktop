import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type * as FastVoiceCommands from "../src/core/fastVoiceCommands.ts";
import type {
  FastVoiceAudioFrame,
  FastVoiceCommandContext,
} from "../src/core/fastVoiceCommands.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import { createHearingTimeline, type HearingTimeline } from "../src/main/hearingTimeline.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

// Stand in for the fast path: record the context it was given and play one cue frame.
const fastSeen: FastVoiceCommandContext[] = [];
vi.mock("../src/core/fastVoiceCommands.ts", async (importOriginal) => {
  const real = await importOriginal<typeof FastVoiceCommands>();
  return {
    ...real,
    tryHandleFastVoiceCommand: async (_said: string, ctx: FastVoiceCommandContext) => {
      fastSeen.push(ctx);
      ctx.onAudioFrame?.({
        samples: new Float32Array(240),
        sampleRate: 24_000,
      } as unknown as FastVoiceAudioFrame);
      return { matched: true, commandKind: "watch", reply: "ok" };
    },
  };
});

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  fastSeen.length = 0;
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface ListenerInternal {
  warm: () => Promise<void>;
  options: {
    onUtterance: (
      text: string,
      sttMs: number,
      speaker: null,
      stats: unknown,
      meta?: { speechEndAt?: number },
    ) => void;
    onSpeechStart: () => void;
  };
}

const PERMISSION = {
  type: "permission",
  request: { id: "p1", title: "t", detail: "d", note: null, sensitive: false },
} as BrainEvent;

const SPOKEN_THINKING = {
  type: "status",
  state: "thinking",
  spoken: true,
  initiated: false,
} as BrainEvent;
const TYPED_THINKING = {
  type: "status",
  state: "thinking",
  spoken: false,
  initiated: false,
} as BrainEvent;
// The shape brain.ts really sends for a follow-through or empty-reply correction of a spoken turn.
const CORRECTION_THINKING = {
  type: "status",
  state: "thinking",
  spoken: true,
  initiated: true,
  away: false,
  correction: true,
} as BrainEvent;

const STATS = { signalRms: 0.1, noiseFloorRms: 0.01 };

async function setup(withHearing: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "astra-hearing-voice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    handsOff: false,
    voice: { ...config.value.voice, needsName: false, alwaysListening: false, speak: "always" },
  });
  const hearing: HearingTimeline = createHearingTimeline({ now: () => Date.now() });
  const brainCalls: string[] = [];
  const interrupts: number[] = [];
  const sent: { type: string }[] = [];
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () =>
      ({
        send: (text: string) => {
          brainCalls.push(text);
        },
        standingPolicy: () => ({ workspace: dir, handsOff: false }),
      }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
    sendToWindow: (_channel, payload) => {
      sent.push(payload as { type: string });
    },
    // The real binder probes the screen through a python helper; no test here needs it.
    spatialBinder: { capture: async () => null } as unknown as SpatialContextBinder,
    interruptBrain: () => {
      interrupts.push(Date.now());
    },
    rebuildTrayMenu: () => undefined,
    ...(withHearing ? { hearing } : {}),
    createBackendOverride: () => ({
      label: "mock-voice",
      supports: () => true,
      warm: async () => undefined,
      synthesize: async () => ({ samples: new Float32Array(2400), sampleRate: 24_000 }),
      rest: async () => undefined,
      dispose: async () => undefined,
    }),
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const listener = controller.listener() as unknown as ListenerInternal;
  listener.warm = async () => undefined;
  controller.setListening(true);
  await vi.waitFor(() => expect(controller.listening()).toBe(true));
  return { controller, listener, hearing, brainCalls, interrupts, sent };
}

describe("hearing timeline in the desktop voice", () => {
  it("a spoken turn begins a record and marks the transcript", async () => {
    const { listener, hearing } = await setup(true);
    const t = Date.now() - 200;
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: t });
    await vi.waitFor(() => expect(hearing.latest()).toBeDefined());
    const turn = hearing.latest();
    expect(turn?.base).toBe("speech-end");
    expect(turn?.marks.transcript).toBeGreaterThanOrEqual(0);
    expect(hearing.transcriptAt()).toBeGreaterThanOrEqual(t);
  });

  it("a fast command times from the end of his speech and marks the cue", async () => {
    const { listener, hearing, brainCalls } = await setup(true);
    const t = Date.now() - 200;
    listener.options.onUtterance("what are you watching", 120, null, STATS, { speechEndAt: t });
    await vi.waitFor(() => expect(fastSeen).toHaveLength(1));
    expect(fastSeen[0]?.eosAtMs).toBe(t);
    expect(typeof fastSeen[0]?.nowMs).toBe("function");
    const turn = hearing.latest();
    expect(turn?.route).toBe("fast");
    expect(turn?.marks.firstCue).toBeGreaterThanOrEqual(0);
    expect(brainCalls).toEqual([]);
  });

  it("acks mark scheduled and started answer audio", async () => {
    const { controller, listener, hearing } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    controller.onBrainEvent(SPOKEN_THINKING);
    const at = (hearing.transcriptAt() ?? 0) + 100;
    controller.ackPlaybackStart({
      chunkId: 1,
      startedAtMs: at,
      durationMs: 500,
      phase: "scheduled",
    });
    expect(hearing.latest()?.marks.answerScheduled).toBeDefined();
    expect(hearing.latest()?.marks.answerStarted).toBeUndefined();
    controller.ackPlaybackStart({
      chunkId: 1,
      startedAtMs: at + 30,
      durationMs: 500,
      phase: "started",
    });
    const marks = hearing.latest()?.marks;
    expect(marks?.answerStarted).toBeDefined();
    // The moment he hears it is when the audio starts, not when the ack arrived.
    expect((marks?.answerStarted ?? 0) - (marks?.answerScheduled ?? 0)).toBe(30);
    expect(hearing.latest()?.heardFrom).toBe("answerStarted");
  });

  it("an ack for audio scheduled before this turn's transcript is ignored", async () => {
    const { controller, listener, hearing } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    controller.onBrainEvent(SPOKEN_THINKING);
    const stale = (hearing.transcriptAt() ?? 0) - 1_000;
    controller.ackPlaybackStart({
      chunkId: 7,
      startedAtMs: stale,
      durationMs: 500,
      phase: "started",
    });
    controller.ackPlaybackStart({ chunkId: 7, startedAtMs: stale, durationMs: 500 });
    expect(hearing.latest()?.marks.answerStarted).toBeUndefined();
    expect(hearing.latest()?.marks.answerScheduled).toBeUndefined();
  });

  it("an ack without a chunkId is ignored", async () => {
    const { controller, listener, hearing } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    controller.onBrainEvent(SPOKEN_THINKING);
    const at = (hearing.transcriptAt() ?? 0) + 100;
    controller.ackPlaybackStart({ startedAtMs: at, durationMs: 500, phase: "started" });
    expect(hearing.latest()?.marks.answerStarted).toBeUndefined();
  });

  it("a barge-in records an interruption", async () => {
    const { controller, listener, hearing, interrupts } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    controller.onBrainEvent(SPOKEN_THINKING);
    controller.setSpeakerPlaying(true);
    listener.options.onSpeechStart();
    expect(interrupts).toHaveLength(1);
    expect(hearing.latest()?.interruptions).toHaveLength(1);
  });

  it("a permission request during the turn marks that it waited on him", async () => {
    const { controller, listener, hearing } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    controller.onBrainEvent(SPOKEN_THINKING);
    expect(hearing.latest()?.waitedOnHim).toBeUndefined();
    const event: BrainEvent = {
      type: "permission",
      request: { id: "p1", title: "t", detail: "d", note: null, sensitive: false },
    } as BrainEvent;
    controller.onBrainEvent(event);
    expect(hearing.latest()?.waitedOnHim).toBe(true);
  });

  it("a typed reply after a spoken turn does not mark the spoken turn", async () => {
    const { controller, listener, hearing, interrupts } = await setup(true);
    listener.options.onUtterance("what are you watching", 120, null, STATS, {
      speechEndAt: Date.now() - 50,
    });
    await vi.waitFor(() => expect(hearing.latest()?.marks.firstCue).toBeDefined());
    const at = (hearing.transcriptAt() ?? 0) + 100;
    controller.onBrainEvent(TYPED_THINKING);
    controller.ackPlaybackStart({ chunkId: 1, startedAtMs: at, durationMs: 500, phase: "started" });
    controller.setSpeakerPlaying(true);
    listener.options.onSpeechStart();
    controller.onBrainEvent(PERMISSION);
    const turn = hearing.latest();
    expect(interrupts).toHaveLength(1);
    expect(turn?.marks.answerStarted).toBeUndefined();
    expect(turn?.interruptions).toEqual([]);
    expect(turn?.waitedOnHim).toBeUndefined();
    expect(turn?.heardFrom).toBe("firstCue");
  });

  it("a correction of a spoken turn keeps the record open for the corrected answer", async () => {
    const { controller, listener, hearing } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    controller.onBrainEvent(SPOKEN_THINKING);
    controller.onBrainEvent(CORRECTION_THINKING);
    const at = (hearing.transcriptAt() ?? 0) + 100;
    controller.ackPlaybackStart({ chunkId: 1, startedAtMs: at, durationMs: 500, phase: "started" });
    expect(hearing.latest()?.marks.answerStarted).toBeDefined();
  });

  it("audio from an earlier turn's reply is not credited to a newer turn until its own reply starts", async () => {
    const { controller, listener, hearing } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    controller.onBrainEvent(SPOKEN_THINKING);
    // He speaks again while turn 1's slow tool is still running.
    listener.options.onUtterance("and another", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.latest()?.seq).toBe(2));
    const lateStart = (hearing.transcriptAt() ?? 0) + 100;
    controller.ackPlaybackStart({
      chunkId: 1,
      startedAtMs: lateStart,
      durationMs: 500,
      phase: "scheduled",
    });
    controller.ackPlaybackStart({
      chunkId: 1,
      startedAtMs: lateStart + 10,
      durationMs: 500,
      phase: "started",
    });
    expect(hearing.latest()?.marks.answerScheduled).toBeUndefined();
    expect(hearing.latest()?.marks.answerStarted).toBeUndefined();
    // A typed message queued ahead of turn 2 runs first; it must not end turn 2's record.
    controller.onBrainEvent(TYPED_THINKING);
    controller.onBrainEvent(SPOKEN_THINKING);
    controller.ackPlaybackStart({
      chunkId: 2,
      startedAtMs: lateStart + 50,
      durationMs: 500,
      phase: "started",
    });
    expect(hearing.latest()?.marks.answerStarted).toBeDefined();
    expect(hearing.recent(2)[0]?.marks.answerStarted).toBeUndefined();
  });

  it("an interruption of an armed reply still pairs with the silence that follows", async () => {
    const { controller, listener, hearing } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    controller.onBrainEvent(SPOKEN_THINKING);
    controller.setSpeakerPlaying(true);
    listener.options.onSpeechStart();
    expect(hearing.latest()?.interruptions).toHaveLength(1);
    controller.playbackStopped(Date.now() + 40);
    expect(hearing.latest()?.interruptions[0]?.silentAfterMs).toBeGreaterThanOrEqual(0);
  });

  it("a typed turn is noted as a time and a spoken one is not", async () => {
    const { controller, hearing } = await setup(true);
    expect(hearing.latestTypedAt()).toBeUndefined();
    controller.onBrainEvent(SPOKEN_THINKING);
    controller.onBrainEvent({
      type: "status",
      state: "thinking",
      spoken: false,
      initiated: true,
    } as BrainEvent);
    expect(hearing.latestTypedAt()).toBeUndefined();
    controller.onBrainEvent(TYPED_THINKING);
    expect(hearing.latestTypedAt()).toBeGreaterThan(0);
  });

  it("a command that never reaches the brain reads as the fast route", async () => {
    const { listener, hearing } = await setup(true);
    listener.options.onUtterance("stop listening", 120, null, STATS, {
      speechEndAt: Date.now() - 50,
    });
    await vi.waitFor(() => expect(hearing.latest()).toBeDefined());
    await vi.waitFor(() => expect(hearing.latest()?.route).toBe("fast"));
  });

  it("with no hearing dep the same paths run and behave as with one", async () => {
    const observe = async (withHearing: boolean) => {
      const env = await setup(withHearing);
      const { controller, listener } = env;
      fastSeen.length = 0;
      listener.options.onUtterance("what are you watching", 120, null, STATS, {
        speechEndAt: Date.now() - 50,
      });
      await vi.waitFor(() => expect(fastSeen).toHaveLength(1));
      const ctx = fastSeen[0];
      controller.ackPlaybackStart({
        chunkId: 1,
        startedAtMs: Date.now(),
        durationMs: 10,
        phase: "started",
      });
      controller.setSpeakerPlaying(true);
      listener.options.onSpeechStart();
      controller.onBrainEvent(PERMISSION);
      return {
        eosPassed: typeof ctx?.eosAtMs === "number",
        heard: env.sent.filter((e) => e.type === "heard"),
        cues: env.sent.filter((e) => e.type === "audio").length,
        interrupts: env.interrupts.length,
        brainCalls: env.brainCalls,
      };
    };
    const without = await observe(false);
    const withOne = await observe(true);
    expect(without.heard).toEqual([
      { type: "heard", text: "what are you watching", noReply: true },
    ]);
    expect(without).toEqual(withOne);
  });
});

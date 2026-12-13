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
    sendToWindow: () => undefined,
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
  return { controller, listener, hearing, brainCalls, interrupts };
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
    const at = (hearing.transcriptAt() ?? 0) + 100;
    controller.ackPlaybackStart({ startedAtMs: at, durationMs: 500, phase: "started" });
    expect(hearing.latest()?.marks.answerStarted).toBeUndefined();
  });

  it("a barge-in records an interruption", async () => {
    const { controller, listener, hearing, interrupts } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    controller.setSpeakerPlaying(true);
    listener.options.onSpeechStart();
    expect(interrupts).toHaveLength(1);
    expect(hearing.latest()?.interruptions).toHaveLength(1);
  });

  it("a permission request during the turn marks that it waited on him", async () => {
    const { controller, listener, hearing } = await setup(true);
    listener.options.onUtterance("hello", 120, null, STATS, { speechEndAt: Date.now() - 50 });
    await vi.waitFor(() => expect(hearing.transcriptAt()).toBeDefined());
    expect(hearing.latest()?.waitedOnHim).toBeUndefined();
    const event: BrainEvent = {
      type: "permission",
      request: { id: "p1", title: "t", detail: "d", note: null, sensitive: false },
    } as BrainEvent;
    controller.onBrainEvent(event);
    expect(hearing.latest()?.waitedOnHim).toBe(true);
  });

  it("with no hearing dep nothing changes", async () => {
    const { controller, listener, hearing } = await setup(false);
    listener.options.onUtterance("what are you watching", 120, null, STATS, {
      speechEndAt: Date.now() - 50,
    });
    await vi.waitFor(() => expect(fastSeen).toHaveLength(1));
    controller.ackPlaybackStart({
      chunkId: 1,
      startedAtMs: Date.now(),
      durationMs: 10,
      phase: "started",
    });
    controller.setSpeakerPlaying(true);
    listener.options.onSpeechStart();
    controller.onBrainEvent({
      type: "permission",
      request: { id: "p1", title: "t", detail: "d", note: null, sensitive: false },
    } as BrainEvent);
    expect(hearing.latest()).toBeUndefined();
  });
});

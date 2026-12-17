import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent, VoiceState } from "../src/shared/ipc.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * Whether what she hears is for her, for her gaze: every voice `state` event says so in
 * `forHer`, and a transcript accepted by her name sends `{ type: "addressed" }`. Driven through
 * the real desktop voice controller (`src/main/voiceControl.ts`) with the listener's own
 * callbacks, as the speech models would call them. Neither carries anything he said.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface ListenerInternal {
  warm: () => Promise<void>;
  options: {
    onState: (state: VoiceState) => void;
    onUtterance: (text: string, sttMs: number, speaker: null, stats: unknown) => void;
  };
}

/** A clear voice in a quiet room, so only the name decides whether the room gate lets it in. */
const STATS = { signalRms: 0.1, noiseFloorRms: 0.01 };

async function setup(needsName: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "astra-look-at-user-voice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    handsOff: false,
    voice: { ...config.value.voice, needsName, alwaysListening: false, speak: "always" },
  });
  const sent: VoiceEvent[] = [];
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () =>
      ({
        send: () => undefined,
        standingPolicy: () => ({ workspace: dir, handsOff: false }),
      }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
    sendToWindow: (channel, payload) => {
      if (channel === "voice:event") sent.push(payload as VoiceEvent);
    },
    // The real binder probes the screen through a python helper; no test here needs it.
    spatialBinder: { capture: async () => null } as unknown as SpatialContextBinder,
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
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
  // "listening" is sent once the speech models have warmed, a moment after the switch.
  await vi.waitFor(() =>
    expect(sent.some((event) => event.type === "state" && event.state === "listening")).toBe(true),
  );
  return { listener, sent };
}

function lastState(sent: readonly VoiceEvent[]): VoiceEvent | undefined {
  return sent.filter((event) => event.type === "state").at(-1);
}

function addressedCount(sent: readonly VoiceEvent[]): number {
  return sent.filter((event) => event.type === "addressed").length;
}

describe("whether what she hears is for her", () => {
  it("with her name required and not yet said, speech is not for her and a TV line is not addressed to her", async () => {
    const { listener, sent } = await setup(true);
    expect(lastState(sent)).toEqual({ type: "state", state: "listening", forHer: false });

    listener.options.onState("hearing");
    expect(lastState(sent)).toEqual({ type: "state", state: "hearing", forHer: false });
    listener.options.onState("transcribing");
    expect(lastState(sent)).toEqual({ type: "state", state: "transcribing", forHer: false });

    // The name check runs as the transcript arrives, before anything is awaited.
    listener.options.onUtterance("and now the weather for the weekend", 120, null, STATS);
    expect(addressedCount(sent)).toBe(0);
    listener.options.onState("hearing");
    expect(lastState(sent)).toEqual({ type: "state", state: "hearing", forHer: false });
  });

  it("a transcript that starts with her name is addressed to her, with no words in the signal, and opens the talk", async () => {
    const { listener, sent } = await setup(true);
    listener.options.onState("hearing");
    listener.options.onState("transcribing");
    listener.options.onUtterance("Astra, tell me a story about the stars", 120, null, STATS);
    const addressed = sent.filter((event) => event.type === "addressed");
    expect(addressed).toEqual([{ type: "addressed" }]);
    expect(Object.keys(addressed[0] ?? {})).toEqual(["type"]);
    await vi.waitFor(() => expect(sent.some((event) => event.type === "heard")).toBe(true));

    // What he says next, without her name, is a follow-up to the talk: for her.
    listener.options.onState("hearing");
    expect(lastState(sent)).toEqual({ type: "state", state: "hearing", forHer: true });
    for (const event of sent.filter((e) => e.type === "state")) {
      expect(Object.keys(event).sort()).toEqual(["forHer", "state", "type"]);
    }
  });

  it("her name alone is addressed to her too", async () => {
    const { listener, sent } = await setup(true);
    listener.options.onUtterance("Hey Astra", 120, null, STATS);
    expect(addressedCount(sent)).toBe(1);
  });

  it("with no name rule, everything heard while she listens is for her, and nothing waits for a name", async () => {
    const { listener, sent } = await setup(false);
    expect(lastState(sent)).toEqual({ type: "state", state: "listening", forHer: true });
    listener.options.onState("hearing");
    expect(lastState(sent)).toEqual({ type: "state", state: "hearing", forHer: true });
    listener.options.onUtterance("tell me a story about the stars", 120, null, STATS);
    await vi.waitFor(() => expect(sent.some((event) => event.type === "heard")).toBe(true));
    expect(addressedCount(sent)).toBe(0);
  });
});

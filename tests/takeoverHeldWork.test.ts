/**
 * "Leave my mouse alone" said over held work, with her real brain and the real hold wiring.
 *
 * Her hands read hands-off, not #203's pointer takeover, so held work let go on after a takeover
 * could take the mouse from him. On next a takeover over held work ends that work, as a stop
 * does: the click waiting on the hold never runs, and nothing is claimed done.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { ControlSeparationController } from "../src/core/controlSeparation.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import type { ListenerOptions } from "../src/core/voice/listener.ts";
import { createVoiceController, type VoiceController } from "../src/main/voiceControl.ts";
import { createVoiceHoldDeps } from "../src/main/voiceHoldWiring.ts";
import type { BrainEvent, VoiceEvent } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain, type Prompted } from "./helpers/scriptedBrain.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const WAIT = { timeout: 4_000 };

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  expectNoThrownErrors();
});

interface ListenerInternals {
  warm: () => Promise<void>;
  options: ListenerOptions;
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function tool(prompt: Prompted, name: string): (input: unknown) => Promise<string> {
  const found = prompt.functions[name];
  if (!found) throw new Error(`no ${name} tool on offer`);
  return (input) => found.handler(input);
}

function shownText(events: BrainEvent[]): string {
  return events
    .filter((event): event is Extract<BrainEvent, { type: "text" }> => event.type === "text")
    .map((event) => event.delta)
    .join("");
}

describe("leave my mouse alone over held work", () => {
  it("ends the held work: the click waiting on the hold never runs, and nothing is claimed done", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-takeover-held-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let controller: VoiceController | null = null;
    const rig = await scriptedBrain(join(dir, "brain"), {
      holdTimers: fakeHoldTimers(),
      // Her click on offer, as it is with her hands: the brain sends it through its CoAct tier,
      // so only the hold and the takeover decide whether the call goes on to her hands.
      tools: (functions) => ({
        ...functions,
        [TOOLS.operate]: {
          description: "Click a control on screen.",
          params: {
            type: "object",
            properties: { action: { type: "string" }, target: { type: "string" } },
          },
          handler: async () => "Clicked Save.",
        },
      }),
      onEmit: (event) => controller?.onBrainEvent(event),
    });
    cleanups.push(() => rig.brain.dispose());
    cleanups.push(() => rig.config.whenSaved());

    const held = deferred();
    const clickAsked = deferred();
    let clickResult: string | null = null;
    rig.script.reply = async (prompt, turn) => {
      if (turn !== 1) {
        // Her work let go on: the next step is the click again.
        await tool(prompt, TOOLS.operate)({ action: "click", target: "Save" });
        return;
      }
      // Mid-reply, so #201's sentence gate lets the sentence out and she is speaking it.
      prompt.say("[[thinking]] Opening the file menu now. Then");
      await held.promise;
      // Her next step is a click, asked for while he is talking over her: it waits on the hold.
      const click = tool(prompt, TOOLS.operate)({ action: "click", target: "Save" });
      clickAsked.resolve();
      try {
        clickResult = await click;
      } catch (error) {
        // The prompt was stopped under the call, and its result dropped with it; any other throw
        // is not that.
        clickResult = prompt.signal.aborted ? "stopped" : `threw: ${String(error)}`;
        throw error;
      }
    };

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    cleanups.push(() => config.whenSaved());
    await config.update({
      voice: {
        ...config.value.voice,
        needsName: false,
        alwaysListening: false,
        speak: "always",
      },
    });
    const events: VoiceEvent[] = [];
    const sep = new ControlSeparationController();
    const spatialBinder = new SpatialContextBinder({
      getCursorPosition: async () => ({ x: 10, y: 10 }),
      getWindowAt: async () => null,
      getElementAtPoint: async () => null,
      runner: () => Promise.reject(new Error("no desktop queries in this test")),
    });
    const voice = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () => rig.brain,
      ...createVoiceHoldDeps({
        brain: () => rig.brain,
        attached: () => null,
        toldStopped: () => undefined,
      }),
      controlSeparation: () => sep,
      sendToWindow: (channel, payload) => {
        if (channel === "voice:event") events.push(payload as VoiceEvent);
      },
      interruptBrain: () => rig.brain.interrupt(),
      rebuildTrayMenu: () => undefined,
      spatialBinder,
      createBackendOverride: () => ({
        label: "mock-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(16_000), sampleRate: 16_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });
    controller = voice;
    cleanups.push(() => voice.dispose());
    await voice.createVoice();
    const listener = voice.listener() as unknown as ListenerInternals;
    listener.warm = async () => undefined;
    voice.setListening(true);
    await vi.waitFor(() => expect(voice.listening()).toBe(true), WAIT);

    rig.brain.send("save my document", { spoken: true });
    await vi.waitFor(
      () =>
        expect(
          events.some((event) => event.type === "audio" && event.text?.includes("file menu")),
        ).toBe(true),
      WAIT,
    );

    // He talks over her: her audio is playing and the listener hears speech start.
    voice.setSpeakerPlaying(true);
    listener.options.onSpeechStart();
    await vi.waitFor(() => expect(rig.brain.isHeldForWords()).toBe(true), WAIT);
    held.resolve();
    await clickAsked.promise;

    listener.options.onUtterance("Leave my mouse alone");
    await rig.brain.whenIdle();

    // The takeover acted as on main, and the held work was ended, not let go on.
    await vi.waitFor(() => expect(sep.getTelemetry().pointerTakeovers).toBe(1), WAIT);
    // The call never got past the hold: the turn was stopped under it. Let go on, it goes on to
    // her hands (here, to the CoAct tier check, which finds no hands in a test, and says so).
    expect(clickResult).toBe("stopped");
    expect(rig.brain.isHeldForWords()).toBe(false);
    // His words were answered here: no turn of hers took them, and she claimed nothing done.
    expect(rig.prompts).toHaveLength(1);
    expect(shownText(rig.events)).not.toMatch(/\b(?:clicked|saved|done)\b/i);
  });
});

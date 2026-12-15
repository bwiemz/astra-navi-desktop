import { mkdtemp, rm } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * CLM-47: the wake word ("Listen for her name") is checked on this computer. Microphone
 * samples go through the real voice controller (`createVoiceController`) and the real
 * `Listener` (voice detection, end of utterance, transcription call, wake-name match with
 * `afterWakeName`) to the brain. The two speech models are stand-ins: a voice detector that
 * hears any loud frame and a recogniser that returns a set transcript, because the real ONNX
 * weights are not in the repository. Every outgoing connection is watched: any `fetch` and
 * any TCP socket the process opens.
 */

const models = vi.hoisted(() => ({
  transcripts: [] as string[],
  recognised: 0,
  loaded: [] as string[],
}));

vi.mock("@huggingface/transformers", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  interface VadInputs {
    input: { data: Float32Array };
    state: unknown;
  }
  return {
    ...actual,
    AutoModel: {
      from_pretrained: async (id: string) => {
        models.loaded.push(id);
        return async (inputs: VadInputs) => {
          const frame = inputs.input.data;
          let sum = 0;
          for (const s of frame) sum += s * s;
          const speech = Math.sqrt(sum / Math.max(1, frame.length)) > 0.01;
          return { output: { data: [speech ? 0.95 : 0.02] }, stateN: inputs.state };
        };
      },
    },
    pipeline: async (_task: string, id: string) => {
      models.loaded.push(id);
      return async () => {
        models.recognised += 1;
        return { text: models.transcripts.shift() ?? "" };
      };
    },
  };
});

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

import { ConfigStore } from "../src/core/config.ts";
import { SpatialContextBinder } from "../src/core/spatialBinding.ts";
import { ENGLISH_STT_MODEL } from "../src/core/voice/listener.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
  models.transcripts.length = 0;
  models.recognised = 0;
  models.loaded.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function until(check: () => boolean, what: string, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** About 0.6 s of a loud tone, then a second of silence: one utterance to the voice detector. */
function oneUtterance(): Float32Array[] {
  const speech = new Float32Array(512 * 20);
  for (let i = 0; i < speech.length; i += 1)
    speech[i] = 0.1 * Math.sin((2 * Math.PI * 220 * i) / 16_000);
  return [speech, new Float32Array(512 * 30)];
}

describe("CLM-47: the wake word is checked on this computer", () => {
  it("hears her name from microphone samples and drops speech without it, with no network call", async () => {
    const fetchCalls: unknown[] = [];
    vi.stubGlobal("fetch", (...args: unknown[]) => {
      fetchCalls.push(args);
      return Promise.reject(new Error("test: the wake word path used the network"));
    });
    const connect = vi.spyOn(Socket.prototype, "connect");

    const dir = await mkdtemp(join(tmpdir(), "astra-wake-"));
    const prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    cleanups.push(async () => {
      if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
      else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
      await rm(dir, { recursive: true, force: true });
    });

    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    await config.update({
      language: "en",
      voice: { ...config.value.voice, alwaysListening: true, speak: "when-spoken-to" },
      // The two speech models are stand-ins with no files on disk, so the listener would wait
      // for the user's yes to download them (helperModelConsentVoice.test.ts): given here.
      helperModels: { ...config.value.helperModels, vad: true, moonshine: true },
    });

    const sentToBrain: string[] = [];
    const events: { type?: string; state?: string; text?: string }[] = [];
    const controller = createVoiceController({
      config,
      mainWindow: () => null,
      brain: () =>
        ({
          send: (text: string) => {
            sentToBrain.push(text);
          },
        }) as unknown as ReturnType<Parameters<typeof createVoiceController>[0]["brain"]>,
      sendToWindow: (channel, payload) => {
        if (channel === "voice:event") events.push(payload as { type?: string });
      },
      interruptBrain: () => undefined,
      rebuildTrayMenu: () => undefined,
      getCursorPosition: async () => ({ x: 0, y: 0 }),
      // What is under the pointer is read with each utterance; this test is about the wake
      // word, so the desktop is not asked (on KDE that is a call to the window manager). The
      // pointer is a set spot with nothing there: given no position, the binder asks the
      // desktop itself (xdotool, then X11 from Python).
      spatialBinder: new SpatialContextBinder({
        getCursorPosition: async () => ({ x: 0, y: 0 }),
        getWindowAt: async () => null,
        getElementAtPoint: async () => null,
      }),
      createBackendOverride: () => ({
        label: "test-voice",
        supports: () => true,
        warm: async () => undefined,
        synthesize: async () => ({ samples: new Float32Array(160), sampleRate: 16_000 }),
        rest: async () => undefined,
        dispose: async () => undefined,
      }),
    });
    cleanups.push(() => controller.dispose());
    expect(controller.nameRequired()).toBe(true);

    await controller.createVoice();
    controller.setListening(true);
    await until(
      () => events.some((e) => e.type === "state" && e.state === "listening"),
      "the listener to start",
    );

    // Speech that does not start with her name is heard, recognised, and dropped.
    models.transcripts.push("what is the weather like tomorrow");
    for (const block of oneUtterance()) controller.feedAudio(block);
    await until(() => models.recognised === 1, "the first utterance to be recognised");
    await new Promise((r) => setTimeout(r, 50));
    expect(sentToBrain).toEqual([]);
    expect(events.some((e) => e.type === "heard")).toBe(false);

    // Speech that starts with her name reaches her, without the name.
    models.transcripts.push("Astra, what time is it?");
    for (const block of oneUtterance()) controller.feedAudio(block);
    await until(() => sentToBrain.length === 1, "the named utterance to reach the brain");
    expect(sentToBrain[0]).toBe("what time is it?");
    expect(events.some((e) => e.type === "heard" && e.text === "what time is it?")).toBe(true);

    // Only the voice detector and the English recogniser were loaded, and nothing left the
    // process: no fetch, no socket.
    expect(models.loaded).toEqual(["onnx-community/silero-vad", ENGLISH_STT_MODEL]);
    expect(fetchCalls).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
  });
});

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { HELPER_MODELS, type HelperModelKey } from "../src/core/helperModels.ts";
import { HUB_MODEL_PINS } from "../src/core/hubModelPins.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { createVoiceController, type VoiceController } from "../src/main/voiceControl.ts";
import type { VoiceEvent } from "../src/shared/ipc.ts";

/**
 * Her ears and her voice live in the desktop app's main process. Switching listening on, or
 * having her speak her replies, is not a yes to downloading the models they need: with none
 * on disk and none allowed she says what is missing and what it would take, and fetches
 * nothing. This drives the app's real voice controller with its real Listener, Speaker and
 * voice backend; only Electron itself is a stand-in. Every request the model library makes
 * goes through the global `fetch`, replaced here by a recorder that refuses.
 */

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const realAllowRemoteModels = hfEnv.allowRemoteModels;
const realEnv = {
  ASTRA_NAVI_DATA_DIR: process.env["ASTRA_NAVI_DATA_DIR"],
  ASTRA_NAVI_MODELS_DIR: process.env["ASTRA_NAVI_MODELS_DIR"],
  AI_CHAN_MODELS_DIR: process.env["AI_CHAN_MODELS_DIR"],
  ASTRA_NAVI_LEGACY_PYTHON_VOICE: process.env["ASTRA_NAVI_LEGACY_PYTHON_VOICE"],
  ASTRA_NAVI_QWEN3_TTS_URL: process.env["ASTRA_NAVI_QWEN3_TTS_URL"],
};
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  hfEnv.allowRemoteModels = realAllowRemoteModels;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  await OnnxVoice.disposeSharedEngines().catch(() => undefined);
  for (const [name, value] of Object.entries(realEnv)) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
});

/** Records every request made through the global `fetch` and refuses it. */
function recordFetches(): string[] {
  // As in a real install, the model library may fetch (tests/setup.ts forbids it).
  hfEnv.allowRemoteModels = true;
  const urls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return Promise.reject(new Error("test: no network"));
  });
  return urls;
}

function pinnedUrls(key: HelperModelKey): string[] {
  const spec = HELPER_MODELS[key];
  const pin = HUB_MODEL_PINS[spec.repo];
  if (!pin) throw new Error(`${spec.repo} is not pinned`);
  return (spec.files ?? []).map(
    (file) => `https://huggingface.co/${spec.repo}/resolve/${pin.revision}/${file}`,
  );
}

/** The app's voice controller on a fresh data folder: no model on disk, no yes for any. */
async function startVoice(
  allowed: readonly HelperModelKey[] = [],
): Promise<{ controller: VoiceController; said: () => string[]; config: ConfigStore }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-helper-voice-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  // Where the controller keeps its models; never the real data folder.
  process.env["ASTRA_NAVI_DATA_DIR"] = dir;
  delete process.env["ASTRA_NAVI_MODELS_DIR"];
  delete process.env["AI_CHAN_MODELS_DIR"];
  delete process.env["ASTRA_NAVI_LEGACY_PYTHON_VOICE"];
  delete process.env["ASTRA_NAVI_QWEN3_TTS_URL"];
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  await config.update({
    // As a user who switched her voice and ears on would have it.
    voice: { ...config.value.voice, alwaysListening: false, speak: "always" },
    helperModels: {
      ...config.value.helperModels,
      ...Object.fromEntries(allowed.map((key) => [key, true])),
    },
  });
  const events: VoiceEvent[] = [];
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () => null,
    sendToWindow: (_channel, payload) => events.push(payload as VoiceEvent),
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
  });
  cleanups.push(() => controller.dispose());
  await controller.createVoice();
  const said = (): string[] =>
    events.flatMap((event) => (event.type === "error" ? [event.message] : []));
  return { controller, said, config };
}

const VOICE_NEEDED =
  "Her replies are text only for now. Speaking aloud needs Kokoro-82M, which is not on this " +
  "computer. This needs a one-time download of about 92 MB from Hugging Face. Allow it in " +
  'Settings under "Helper models", or run `astra models helpers download kokoro`.';
const EARS_NEEDED =
  "Voice could not start: Listening needs Silero VAD and Moonshine Base, which are not on " +
  "this computer. This needs a one-time download of about 69 MB from Hugging Face. Allow it " +
  'in Settings under "Helper models", or run `astra models helpers download vad moonshine`.';

describe("her voice and ears in the desktop app, with no speech model on this computer", () => {
  it("switching listening on is not a yes: it says what her ears and her voice each need, stays off, and fetches nothing", async () => {
    const fetched = recordFetches();
    const { controller, said } = await startVoice();

    controller.setListening(true);

    await vi.waitFor(() => expect(said()).toContain(EARS_NEEDED));
    expect(said()).toContain(VOICE_NEEDED);
    expect(controller.listening()).toBe(false);
    expect(fetched).toEqual([]);
  });

  it("a reply she would have spoken stays text, said once and not at every reply, and fetches nothing", async () => {
    const fetched = recordFetches();
    const { controller, said } = await startVoice();

    for (const delta of ["Good morning.", "It is raining."]) {
      controller.onBrainEvent({
        type: "status",
        state: "thinking",
        spoken: true,
        initiated: false,
      });
      controller.onBrainEvent({ type: "text", delta });
      controller.onBrainEvent({ type: "status", state: "idle" });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(said()).toEqual([VOICE_NEEDED]);
    expect(fetched).toEqual([]);
  });

  it("with her voice allowed and her ears not, speaking asks only for Kokoro's pinned files, and listening still fetches nothing", async () => {
    const fetched = recordFetches();
    const { controller, said } = await startVoice(["kokoro"]);

    controller.setListening(true);
    await vi.waitFor(() => expect(said()).toContain(EARS_NEEDED));
    // Her voice was warmed for listening: that is the allowed download, refused by the recorder.
    await vi.waitFor(() => expect(fetched.length).toBeGreaterThan(0));

    expect(said()).not.toContain(VOICE_NEEDED);
    for (const url of fetched) expect(pinnedUrls("kokoro")).toContain(url);
  });
});

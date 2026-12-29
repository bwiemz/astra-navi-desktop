import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import type { Config } from "../src/core/config.ts";
import { ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { ExpressiveGpuTtsBackend } from "../src/core/voice/expressiveGpuTts.ts";
import { FullVoice } from "../src/core/voice/fullVoice.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { createVoiceController } from "../src/main/voiceControl.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

type Voice = Config["voice"];

let dir = "";
const ended: (() => Promise<void>)[] = [];

/** The voice's Python program and its model, as its set-up leaves them (their content is not used). */
function setUpTheDesignedVoice(): void {
  const bin = join(dir, "voice-env", "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "python"), "");
  writeFileSync(join(dir, "voice-env", ".astranavi-voice-ready"), "");
  const model = join(dir, "models", "Qwen3-TTS-12Hz-0.6B-Base");
  mkdirSync(model, { recursive: true });
  writeFileSync(join(model, "config.json"), "{}");
}

/** Her voice, built the way `mainRuntimeWiring.ts` builds it: with both getters, always. */
async function voiceOf(changes: Partial<Voice>, vram: "8gb" | "24gb" = "24gb") {
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const set = (next: Partial<Voice>) =>
    config.update({ voice: { ...config.value.voice, ...next } });
  await set(changes);
  const governor = new ResourceGovernor({ vramBudgetProfile: vram });
  const controller = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () => null,
    sendToWindow: () => undefined,
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    expressiveGpuTtsConfig: () => config.value.voice.expressiveGpuTts,
    resourceGovernor: () => governor,
    getFreeVramBytes: () => Promise.resolve(12 * 1024 ** 3),
  });
  ended.push(() => controller.dispose());
  await controller.createVoice();
  return { controller, set };
}

const ownServer: NonNullable<Voice["expressiveGpuTts"]> = {
  enabled: true,
  userConsented: true,
  mode: "local-gpu",
  engine: "qwen3-tts",
  provider: "qwen3-tts",
  endpointUrl: "http://127.0.0.1:9090",
  model: "qwen3-tts-0.6b",
  voice: "astra",
  sampleRate: 24_000,
  responseFormat: "pcm_s16le",
  pinnedCertSha256: "",
  timeoutMs: 12_000,
  minVramGb: 16,
  minFreeVramGb: 2,
  allowBelow16GbOverride: false,
  authToken: "",
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-designed-voice-"));
  vi.stubEnv("ASTRA_NAVI_MODELS_DIR", join(dir, "models"));
  vi.stubEnv("ASTRA_NAVI_VOICE_PYTHON", join(dir, "voice-env", "bin", "python"));
  vi.stubEnv("ASTRA_NAVI_LEGACY_PYTHON_VOICE", "");
  vi.stubEnv("ASTRA_NAVI_QWEN3_TTS_URL", "");
});

afterEach(async () => {
  while (ended.length > 0) await ended.pop()?.();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("a designed voice chosen in Settings", () => {
  it("speaks once it is set up, although the voice server of her own is off", async () => {
    setUpTheDesignedVoice();
    const { controller } = await voiceOf({ engine: "full", design: "aria" });
    expect(controller.fullVoiceReady()).toBe(true);
    expect(controller.voiceBackend()).toBeInstanceOf(ExpressiveGpuTtsBackend);
    expect(controller.expressiveTtsStatus()).toMatchObject({
      gpuEligible: true,
      endpointHost: "local-cached",
      lastFallbackReason: "none",
    });
  });

  it("speaks as well when that server was saved as off", async () => {
    setUpTheDesignedVoice();
    const { controller } = await voiceOf({
      engine: "full",
      expressiveGpuTts: { ...ownServer, enabled: false, mode: "off" },
    });
    expect(controller.expressiveTtsStatus()).toMatchObject({ gpuEligible: true });
  });

  it("says why she keeps the light voice on a card with less than 16 GB", async () => {
    setUpTheDesignedVoice();
    const { controller } = await voiceOf({ engine: "full" }, "8gb");
    expect(controller.expressiveTtsStatus()).toMatchObject({
      gpuEligible: false,
      lastFallbackReason: "vram-tier-below-16gb",
    });
  });

  it("leaves the light voice where that is chosen, or where the designed one is not set up", async () => {
    setUpTheDesignedVoice();
    const light = await voiceOf({ engine: "light" });
    expect(light.controller.expressiveTtsStatus()?.gpuEligible ?? false).toBe(false);
    await rm(join(dir, "models"), { recursive: true });
    const missing = await voiceOf({ engine: "full" });
    expect(missing.controller.fullVoiceReady()).toBe(false);
    expect(missing.controller.expressiveTtsStatus()?.gpuEligible ?? false).toBe(false);
  });

  it("says that an answer only in Japanese is written down, where the light voice speaks, and else reads it", async () => {
    setUpTheDesignedVoice();
    for (const [engine, isDue] of [["light", true], ["full", false]] as const) {
      const { controller } = await voiceOf({ engine });
      const speaker = controller.speaker();
      speaker?.beginReply("r1");
      speaker?.push("猫は独立心が強く、よく眠ります。");
      expect(speaker?.writtenLineDue(), engine).toBe(isDue);
      speaker?.stop();
    }
  });

  it("gives way to the voice server he switched on, and comes back when it is off again", async () => {
    setUpTheDesignedVoice();
    const { controller, set } = await voiceOf({ engine: "full", expressiveGpuTts: ownServer });
    // Saving that setting does not build her voice again: the change counts all the same.
    const speaksFrom = () => controller.expressiveTtsStatus()?.endpointHost;
    expect(speaksFrom()).toBe("127.0.0.1");
    await set({ expressiveGpuTts: { ...ownServer, enabled: false, mode: "off" } });
    expect(speaksFrom()).toBe("local-cached");
    expect(controller.expressiveTtsStatus()).toMatchObject({ gpuEligible: true });
    await set({ expressiveGpuTts: ownServer });
    expect(speaksFrom()).toBe("127.0.0.1");
  });

  it("begins to load when a message is coming that she will answer aloud", async () => {
    setUpTheDesignedVoice();
    const designed = vi.spyOn(FullVoice.prototype, "warm").mockResolvedValue();
    const light = vi.spyOn(OnnxVoice.prototype, "warm").mockResolvedValue();
    vi.spyOn(OnnxVoice.prototype, "modelsMissing").mockReturnValue([]);
    const { controller, set } = await voiceOf({ engine: "full", speak: "when-spoken-to" });
    controller.messageComing();
    await set({ speak: "always" });
    expect(designed).not.toHaveBeenCalled();
    controller.messageComing();
    await vi.waitFor(() => expect(designed).toHaveBeenCalledTimes(1));
    // The light one stands in for it until then.
    await vi.waitFor(() => expect(light).toHaveBeenCalledWith({ primeInference: true }));
  });

  it("wakes the light voice where that is the one she speaks with", async () => {
    const light = vi.spyOn(OnnxVoice.prototype, "warm").mockResolvedValue();
    const { controller } = await voiceOf({ engine: "light", speak: "always" });
    controller.messageComing();
    await vi.waitFor(() => expect(light).toHaveBeenCalledWith({ primeInference: true }));
  });
});

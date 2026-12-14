import { describe, expect, it, vi } from "vitest";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import {
  hearingTarget,
  voiceTarget,
  type VoiceRepairApi,
} from "../src/core/selfRepair/targets/voiceAndHearing.ts";
import type { ConfigStore } from "../src/core/config.ts";
import { createVoiceAudioHandlers } from "../src/daemon/handlers/voiceAudioHandlers.ts";

/** A voice that reports an expressive GPU backend, as one configured for it would. */
const hoisted = vi.hoisted(() => ({ yielded: false, built: 0 }));

vi.mock("../src/core/voice/daemonVoice.ts", () => ({
  DaemonVoice: class {
    constructor() {
      hoisted.built += 1;
      hoisted.yielded = false;
    }
    status() {
      return {
        expressiveTts: {
          enabled: true,
          activeBackend: "expressive-gpu",
          gameModeYielded: hoisted.yielded,
        },
      };
    }
    speak() {
      return Promise.resolve({
        samples: new Float32Array(24_000).fill(0.5),
        sampleRate: 24_000,
        voice: "x",
      });
    }
    yieldForGame() {
      hoisted.yielded = true;
    }
    dispose() {
      return Promise.resolve();
    }
    interrupt() {
      return false;
    }
  },
}));

const signal = new AbortController().signal;

function controller() {
  const config = {
    value: { voice: { speak: "always", name: "af_heart", design: "" }, language: "en" },
  } as unknown as ConfigStore;
  const c = createVoiceAudioHandlers({
    config,
    dataPath: "/nonexistent-astra-data",
    workspacePath: "/nonexistent-astra-ws",
    getPrivateDirs: () => [],
    mayDownloadHelper: () => false,
    getBrain: () => null,
    getFastVoiceTimers: () => null,
    getFastFollowUps: () => null,
    getMissionInbox: () => null,
    getGameWatch: () => null,
    getBuildWatch: () => null,
    getStandingOrders: () => null,
    getIpcServer: () => null,
  });
  c.open();
  return c;
}

describe("GPU declarations stay current", () => {
  it("after a rebuild, an expressive GPU voice still declares GPU for fixes and verify", async () => {
    const c = controller();
    await c.repair.voice.synthTest();
    const target = voiceTarget("daemon", c.repair.voice, new FakeRepairClock());
    expect(target.verifyUsesGpu).toBe(true);
    await c.repair.voice.rebuild();
    // Not yet rebuilt or spoken since: the new attempt must still read as GPU work.
    expect(target.verifyUsesGpu).toBe(true);
    expect(target.fixes().every((f) => f.id === "cpu-voice" || f.gpu)).toBe(true);
    const verified = await target.verify(signal);
    expect(verified.ok).toBe(true);
    expect(hoisted.built).toBe(2);
    expect(target.verifyUsesGpu).toBe(true);
  });

  it("a cpu-voice workaround in effect reads as not GPU, and a rebuild brings the GPU back", async () => {
    const c = controller();
    await c.repair.voice.synthTest();
    await c.repair.voice.cpuFallback?.();
    expect(c.repair.voice.usesGpu?.()).toBe(false);
    await c.repair.voice.rebuild();
    expect(c.repair.voice.usesGpu?.()).toBe(true);
  });

  it("the hearing round trip declares GPU when the voice it speaks with is on the card", () => {
    let gpu = true;
    const voice: VoiceRepairApi = {
      rebuild: () => Promise.resolve(),
      synthTest: () => Promise.resolve({ samples: new Float32Array(1), sampleRate: 24_000 }),
      state: () => "ok",
      lastErrorClass: () => null,
      usesGpu: () => gpu,
    };
    const hearing = {
      rebuild: () => Promise.resolve(),
      transcribe: () => Promise.resolve(""),
      state: () => "ok" as const,
      lastErrorClass: () => null,
    };
    const t = hearingTarget("daemon", hearing, new FakeRepairClock(), voice);
    expect(t.verifyUsesGpu).toBe(true);
    gpu = false;
    expect(t.verifyUsesGpu).toBe(false);
    expect(hearingTarget("daemon", hearing, new FakeRepairClock()).verifyUsesGpu).toBe(false);
  });
});

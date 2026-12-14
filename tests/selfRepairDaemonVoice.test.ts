import { describe, expect, it } from "vitest";
import { FakeRepairClock } from "../src/core/selfRepair/clock.ts";
import type { ErrorClass } from "../src/core/selfRepair/signature.ts";
import {
  TEST_PHRASE,
  hearingTarget,
  isAudibleSpeech,
  voiceTarget,
  type HearingRepairApi,
  type VoiceRepairApi,
} from "../src/core/selfRepair/targets/voiceAndHearing.ts";
import type { ConfigStore } from "../src/core/config.ts";
import {
  createVoiceAudioHandlers,
  type HearingTranscriber,
  type VoiceAudioController,
} from "../src/daemon/handlers/voiceAudioHandlers.ts";
import type { KokoroLikeEngine } from "../src/core/voice/onnxVoice.ts";
import { standInVoice } from "./helpers/standInVoice.ts";

const signal = new AbortController().signal;

function loud(seconds: number, rate: number, level = 0.5): Float32Array {
  return new Float32Array(Math.round(seconds * rate)).fill(level);
}

type Settings = { speak: string; name: string; design: string };

function build(options: {
  loadEngine?: (dir: string) => Promise<KokoroLikeEngine>;
  transcriber?: HearingTranscriber;
  settings?: Settings;
  mayDownload?: () => boolean;
}): { controller: VoiceAudioController; settings: Settings } {
  const settings = options.settings ?? { speak: "always", name: "af_heart", design: "" };
  const config = {
    value: { voice: settings, language: "en", idleUnloadMinutes: 5 },
  } as unknown as ConfigStore;
  const controller = createVoiceAudioHandlers({
    config,
    dataPath: "/nonexistent-astra-data",
    workspacePath: "/nonexistent-astra-ws",
    getPrivateDirs: () => [],
    mayDownloadHelper: () => false,
    voiceOverrides: {
      ...(options.loadEngine ? { loadEngine: options.loadEngine } : {}),
      mayDownload: options.mayDownload ?? (() => false),
    },
    ...(options.transcriber ? { hearingOverrides: { transcriber: options.transcriber } } : {}),
    getBrain: () => null,
    getFastVoiceTimers: () => null,
    getFastFollowUps: () => null,
    getMissionInbox: () => null,
    getGameWatch: () => null,
    getBuildWatch: () => null,
    getStandingOrders: () => null,
    getIpcServer: () => null,
  });
  controller.open();
  return { controller, settings };
}

function fakeTranscriber(
  transcribe: (samples: Float32Array) => Promise<string>,
  missing = false,
): HearingTranscriber & { rested: number } {
  const t = {
    rested: 0,
    transcribe,
    modelMissing: () => missing,
    rest: () => {
      t.rested += 1;
      return Promise.resolve();
    },
  };
  return t;
}

describe("daemon repair API", () => {
  it("a voice build that rejects calls onError with voice-error and marks the voice broken", async () => {
    const { controller } = build({ loadEngine: () => Promise.reject(new Error("failed to load")) });
    const kinds: string[] = [];
    controller.repair.onError((k) => kinds.push(k));
    await expect(controller.repair.voice.synthTest()).rejects.toThrow();
    expect(kinds).toEqual(["voice-error"]);
    expect(controller.repair.voice.state()).toBe("broken");
    expect(controller.repair.voice.lastErrorClass()).toBe("load");
  });

  it("the unsubscribe stops a listener", async () => {
    const { controller } = build({ loadEngine: () => Promise.reject(new Error("x")) });
    const kinds: string[] = [];
    const off = controller.repair.onError((k) => kinds.push(k));
    off();
    await expect(controller.repair.voice.synthTest()).rejects.toThrow();
    expect(kinds).toEqual([]);
  });

  it("rebuild disposes the old voice and the next synthTest builds a fresh one", async () => {
    const stand = standInVoice();
    const { controller } = build({ loadEngine: stand.loadEngine });
    const first = await controller.repair.voice.synthTest();
    expect(first.samples.length).toBeGreaterThan(0);
    expect(stand.loads).toBe(1);
    await controller.repair.voice.rebuild();
    expect(stand.disposed).toBe(1);
    await controller.repair.voice.synthTest();
    expect(stand.loads).toBe(2);
    expect(stand.said[0]?.text).toBe(TEST_PHRASE);
  });

  it("synthTest works while the voice is muted and a success clears broken", async () => {
    const stand = standInVoice();
    let fail = true;
    const { controller } = build({
      loadEngine: () =>
        fail ? Promise.reject(new Error("failed to load")) : stand.loadEngine("x"),
    });
    await expect(controller.repair.voice.synthTest()).rejects.toThrow();
    expect(controller.repair.voice.state()).toBe("broken");
    fail = false;
    controller.setVoiceMuteState({ voice: true });
    expect(controller.repair.voice.state()).toBe("off");
    controller.setVoiceMuteState({ voice: false });
    const out = await controller.repair.voice.synthTest();
    expect(out.samples.length).toBeGreaterThan(0);
    expect(controller.repair.voice.state()).toBe("ok");
  });

  it("voice is off when the setting is never", () => {
    const { controller } = build({ settings: { speak: "never", name: "x", design: "" } });
    expect(controller.repair.voice.state()).toBe("off");
  });

  it("voice_off and model_not_downloaded (download not allowed) read as off; busy stays ok", async () => {
    const { controller } = build({}); // real loader would hit the missing model
    await expect(controller.repair.voice.synthTest()).rejects.toThrow();
    expect(controller.repair.voice.state()).toBe("off");
    const kinds: string[] = [];
    controller.repair.onError((k) => kinds.push(k));
    expect(kinds).toEqual([]);

    const stand = standInVoice({ gate: new Promise(() => undefined) });
    const busy = build({ loadEngine: stand.loadEngine });
    const pending: Promise<unknown>[] = [];
    for (let i = 0; i < 40; i += 1) {
      pending.push(busy.controller.speak({ text: `Hello number ${i}.` }).catch((e: unknown) => e));
    }
    // The first requests never finish; the overflow is refused with `busy`.
    const refused = await Promise.race(pending.slice(10));
    expect((refused as { code?: string }).code).toBe("busy");
    expect(busy.controller.repair.voice.state()).toBe("ok");
  });

  it("other voice errors (empty text) are not breakage", async () => {
    const stand = standInVoice();
    const { controller } = build({ loadEngine: stand.loadEngine });
    await expect(controller.speak({ text: "   " })).rejects.toThrow();
    expect(controller.repair.voice.state()).toBe("ok");
  });

  it("cpuFallback drops expressive GPU in memory only", async () => {
    const stand = standInVoice();
    const { controller } = build({ loadEngine: stand.loadEngine });
    expect(controller.repair.voice.cpuFallback).toBeTypeOf("function");
    await controller.repair.voice.cpuFallback?.();
    expect(controller.repair.voice.usesGpu?.()).toBe(false);
  });

  it("hearing: a transcribe throw is broken and calls onError; success clears it", async () => {
    let fail = true;
    const t = fakeTranscriber(() =>
      fail ? Promise.reject(new Error("transcriber failed to load")) : Promise.resolve("hi"),
    );
    const { controller } = build({ transcriber: t });
    const kinds: string[] = [];
    controller.repair.onError((k) => kinds.push(k));
    await expect(controller.repair.hearing.transcribe(new Float32Array(16_000))).rejects.toThrow();
    expect(kinds).toEqual(["hearing-error"]);
    expect(controller.repair.hearing.state()).toBe("broken");
    expect(controller.repair.hearing.lastErrorClass()).toBe("load");
    fail = false;
    expect(await controller.repair.hearing.transcribe(new Float32Array(16_000))).toBe("hi");
    expect(controller.repair.hearing.state()).toBe("ok");
  });

  it("hearing: the overload refusal is not breakage", async () => {
    const t = fakeTranscriber(() => Promise.resolve("x"));
    const { controller } = build({ transcriber: t });
    controller.beginClose();
    await expect(controller.repair.hearing.transcribe(new Float32Array(10))).rejects.toThrow();
    expect(controller.repair.hearing.state()).not.toBe("broken");
  });

  it("hearing is off when the mic is muted or the model is missing; rebuild rests the ears", async () => {
    const t = fakeTranscriber(() => Promise.resolve("x"));
    const { controller } = build({ transcriber: t });
    expect(controller.repair.hearing.state()).toBe("ok");
    controller.setVoiceMuteState({ mic: true });
    expect(controller.repair.hearing.state()).toBe("off");
    controller.setVoiceMuteState({ mic: false });
    await controller.repair.hearing.rebuild();
    expect(t.rested).toBe(1);
    expect(await controller.repair.hearing.transcribe(new Float32Array(10))).toBe("x");

    const missing = build({ transcriber: fakeTranscriber(() => Promise.resolve(""), true) });
    expect(missing.controller.repair.hearing.state()).toBe("off");
  });
});

function fakeVoiceApi(over: Partial<VoiceRepairApi> = {}): VoiceRepairApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    rebuild: () => {
      calls.push("rebuild");
      return Promise.resolve();
    },
    synthTest: () => {
      calls.push("synth");
      return Promise.resolve({ samples: loud(1, 24_000), sampleRate: 24_000 });
    },
    state: () => "ok",
    lastErrorClass: () => null,
    ...over,
  };
}

function fakeHearingApi(
  transcribe: (s: Float32Array) => Promise<string>,
): HearingRepairApi & { calls: string[]; inputs: Float32Array[] } {
  const calls: string[] = [];
  const inputs: Float32Array[] = [];
  return {
    calls,
    inputs,
    rebuild: () => {
      calls.push("rebuild");
      return Promise.resolve();
    },
    transcribe: (s) => {
      inputs.push(s);
      return transcribe(s);
    },
    state: () => "ok",
    lastErrorClass: () => null,
  };
}

describe("isAudibleSpeech", () => {
  it("needs both level and length", () => {
    expect(isAudibleSpeech(loud(1, 24_000), 24_000)).toBe(true);
    expect(isAudibleSpeech(new Float32Array(24_000), 24_000)).toBe(false);
    expect(isAudibleSpeech(loud(0.2, 24_000), 24_000)).toBe(false);
    expect(isAudibleSpeech(loud(1, 24_000, 0.005), 24_000)).toBe(false);
    expect(isAudibleSpeech(new Float32Array(0), 24_000)).toBe(false);
  });
});

describe("voiceTarget", () => {
  it("has the fixed fixes, flags and timeout", () => {
    const t = voiceTarget("daemon", fakeVoiceApi(), new FakeRepairClock());
    expect(t.id).toEqual({ kind: "voice", host: "daemon" });
    expect(t.fixes().map((f) => [f.id, f.restartType, f.gpu])).toEqual([
      ["rebuild", true, false],
      ["rebuild-later", true, false],
    ]);
    expect(t.voiceOrHearing).toBe(true);
    expect(t.verifyTimeoutMs).toBe(60_000);
    expect(t.verifyUsesGpu).toBe(false);
  });

  it("offers cpu-voice only with cpuFallback, as a workaround, and marks gpu when used", async () => {
    let gpu = true;
    const calls: string[] = [];
    const api = fakeVoiceApi({
      usesGpu: () => gpu,
      cpuFallback: () => {
        calls.push("cpu");
        return Promise.resolve();
      },
    });
    const t = voiceTarget("desktop", api, new FakeRepairClock());
    const fixes = t.fixes();
    const cpu = fixes.find((f) => f.id === "cpu-voice");
    expect(cpu?.workaround).toBe(true);
    expect(cpu?.restartType).toBe(false);
    expect(fixes.find((f) => f.id === "rebuild")?.gpu).toBe(true);
    expect(t.verifyUsesGpu).toBe(true);
    await cpu?.run(signal);
    expect(calls).toEqual(["cpu"]);
    gpu = false;
    expect(t.fixes().find((f) => f.id === "rebuild")?.gpu).toBe(false);
  });

  it("rebuild-later waits 30 s on the clock first", async () => {
    const clock = new FakeRepairClock();
    const api = fakeVoiceApi();
    const later = voiceTarget("daemon", api, clock)
      .fixes()
      .find((f) => f.id === "rebuild-later");
    const run = later?.run(signal);
    await Promise.resolve();
    expect(api.calls).toEqual([]);
    await clock.advance(30_000);
    await run;
    expect(api.calls).toEqual(["rebuild"]);
  });

  it("rebuild-later whose part is in use when the 30 s end waits, and rebuilds only once it is free", async () => {
    const clock = new FakeRepairClock();
    const api = fakeVoiceApi();
    const t = voiceTarget("desktop", api, clock);
    let busy = false;
    // As a host adds it, after the target is made: read when the rebuild is about to run.
    t.inUse = () => busy;
    const later = t.fixes().find((f) => f.id === "rebuild-later");
    let done = false;
    const run = later?.run(new AbortController().signal).then(() => {
      done = true;
    });
    await clock.advance(20_000);
    busy = true; // a sentence begins during the wait
    await clock.advance(10_000);
    await clock.advance(60_000);
    expect(api.calls).toEqual([]);
    expect(done).toBe(false);
    busy = false;
    await clock.advance(1_000);
    await run;
    expect(api.calls).toEqual(["rebuild"]);
  });

  it("rebuild also waits while the part is in use when it is about to run", async () => {
    const clock = new FakeRepairClock();
    const api = fakeVoiceApi();
    const t = voiceTarget("desktop", api, clock);
    let busy = true;
    t.inUse = () => busy;
    const run = t
      .fixes()
      .find((f) => f.id === "rebuild")
      ?.run(new AbortController().signal);
    await clock.advance(10_000);
    expect(api.calls).toEqual([]);
    busy = false;
    await clock.advance(1_000);
    await run;
    expect(api.calls).toEqual(["rebuild"]);
  });

  it("a stopped job's wait for a quiet part ends with its signal, and nothing is rebuilt", async () => {
    const clock = new FakeRepairClock();
    const api = fakeVoiceApi();
    const t = voiceTarget("desktop", api, clock);
    t.inUse = () => true;
    const stop = new AbortController();
    const run = t
      .fixes()
      .find((f) => f.id === "rebuild-later")
      ?.run(stop.signal);
    await clock.advance(40_000);
    stop.abort();
    // Settles on the abort alone: the clock does not move.
    await run;
    expect(api.calls).toEqual([]);
    expect(clock.pendingSleeps()).toBe(0);
  });

  it("probe maps the states", async () => {
    let state: "off" | "ok" | "broken" = "off";
    let cls: ErrorClass | null = null;
    const t = voiceTarget(
      "daemon",
      fakeVoiceApi({ state: () => state, lastErrorClass: () => cls }),
      new FakeRepairClock(),
    );
    expect(await t.probe()).toEqual({ state: "off" });
    state = "ok";
    expect(await t.probe()).toEqual({ state: "ok" });
    state = "broken";
    expect(await t.probe()).toEqual({ state: "broken", errorClass: "other" });
    cls = "oom";
    expect(await t.probe()).toEqual({ state: "broken", errorClass: "oom" });
  });

  it("verify passes on audible samples and fails on silence, never playing", async () => {
    const good = voiceTarget("daemon", fakeVoiceApi(), new FakeRepairClock());
    expect(await good.verify(signal)).toEqual({ ok: true, what: "a test phrase made in memory" });
    const silent = fakeVoiceApi({
      synthTest: () => Promise.resolve({ samples: new Float32Array(24_000), sampleRate: 24_000 }),
    });
    const bad = await voiceTarget("daemon", silent, new FakeRepairClock()).verify(signal);
    expect(bad.ok).toBe(false);
    expect(bad.what).toBe("a test phrase made in memory");
    const throws = fakeVoiceApi({ synthTest: () => Promise.reject(new Error("boom")) });
    expect((await voiceTarget("daemon", throws, new FakeRepairClock()).verify(signal)).ok).toBe(
      false,
    );
  });
});

describe("hearingTarget", () => {
  it("has rebuild and rebuild-later, no gpu, flags", () => {
    const t = hearingTarget(
      "daemon",
      fakeHearingApi(() => Promise.resolve("")),
      new FakeRepairClock(),
    );
    expect(t.id).toEqual({ kind: "hearing", host: "daemon" });
    expect(t.fixes().map((f) => [f.id, f.restartType, f.gpu])).toEqual([
      ["rebuild", true, false],
      ["rebuild-later", true, false],
    ]);
    expect(t.voiceOrHearing).toBe(true);
    expect(t.verifyTimeoutMs).toBe(60_000);
    expect(t.verifyUsesGpu).toBe(false);
  });

  it("rebuild-later waits while the listener is in use when the 30 s end, then rebuilds", async () => {
    const clock = new FakeRepairClock();
    const hearing = fakeHearingApi(() => Promise.resolve(""));
    const t = hearingTarget("desktop", hearing, clock);
    let busy = true; // his speech is being captured
    t.inUse = () => busy;
    const run = t
      .fixes()
      .find((f) => f.id === "rebuild-later")
      ?.run(new AbortController().signal);
    await clock.advance(30_000);
    await clock.advance(30_000);
    expect(hearing.calls).toEqual([]);
    busy = false;
    await clock.advance(1_000);
    await run;
    expect(hearing.calls).toEqual(["rebuild"]);
  });

  it("round trip resamples the phrase to 16 kHz and matches a whole word, ignoring case", async () => {
    const hearing = fakeHearingApi(() => Promise.resolve("Hello, TWO there"));
    const voice = fakeVoiceApi();
    const result = await hearingTarget("daemon", hearing, new FakeRepairClock(), voice).verify(
      signal,
    );
    expect(result).toEqual({ ok: true, what: "it heard a test phrase" });
    expect(hearing.inputs[0]?.length).toBe(16_000);
  });

  it("round trip fails when no phrase word is heard (and not on substrings)", async () => {
    const hearing = fakeHearingApi(() => Promise.resolve("someone phoned"));
    const result = await hearingTarget(
      "daemon",
      hearing,
      new FakeRepairClock(),
      fakeVoiceApi(),
    ).verify(signal);
    expect(result.ok).toBe(false);
    expect(result.what).toBe("it heard a test phrase");
  });

  it("with the voice broken, transcribes 16,000 zeros and passes on no throw", async () => {
    const hearing = fakeHearingApi(() => Promise.resolve(""));
    const voice = fakeVoiceApi({ state: () => "broken" });
    const result = await hearingTarget("daemon", hearing, new FakeRepairClock(), voice).verify(
      signal,
    );
    expect(result).toEqual({ ok: true, what: "it loaded and ran on silence" });
    expect(hearing.inputs[0]?.length).toBe(16_000);
    expect(hearing.inputs[0]?.every((v) => v === 0)).toBe(true);
    expect(voice.calls).toEqual([]);
  });

  it("with no voice given, it also uses silence; a throw fails", async () => {
    const hearing = fakeHearingApi(() => Promise.reject(new Error("x")));
    const result = await hearingTarget("daemon", hearing, new FakeRepairClock()).verify(signal);
    expect(result.ok).toBe(false);
    expect(result.what).toBe("it loaded and ran on silence");
  });

  it("probe maps states", async () => {
    const h = fakeHearingApi(() => Promise.resolve(""));
    h.state = () => "broken";
    h.lastErrorClass = () => "timeout";
    expect(await hearingTarget("daemon", h, new FakeRepairClock()).probe()).toEqual({
      state: "broken",
      errorClass: "timeout",
    });
  });
});

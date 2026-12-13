import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WyomingTcpClient } from "../plugins/home-assistant-mqtt/wyoming.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { MAX_HEARD_SECONDS, MAX_WAITING_TO_BE_HEARD } from "../src/core/voice/heardAudio.ts";
import { floatToPcm16le } from "../src/core/voice/pcm16.ts";
import {
  AstraDaemon,
  type AstraDaemonOptions,
  type HearingTranscriber,
} from "../src/daemon/runtime.ts";

/**
 * Turning what a voice satellite heard into words, through the daemon itself: a real
 * `AstraDaemon` on a temporary data folder, its real Wyoming listener on 127.0.0.1 and a real
 * Wyoming client. The Whisper model is never loaded: a stand-in takes its place where the
 * daemon would build the real transcriber, and the tests of the real one stop before any
 * model file is read. Every request the model library could make goes through the global
 * `fetch`, replaced by a recorder that refuses.
 */

const WYOMING_TOKEN = generateListenerToken();
const realAllowRemoteModels = hfEnv.allowRemoteModels;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  vi.restoreAllMocks();
  hfEnv.allowRemoteModels = realAllowRemoteModels;
});

async function startDaemon(options: AstraDaemonOptions = {}): Promise<AstraDaemon> {
  const dir = await mkdtemp(join(tmpdir(), "astra-daemon-hearing-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...options,
  });
  cleanups.push(() => daemon.stop());
  await daemon.start();
  return daemon;
}

/** Turns the daemon's own Wyoming listener on, on a free loopback port, with a client on it. */
async function satellite(daemon: AstraDaemon): Promise<WyomingTcpClient> {
  const cfg = daemon.getConfigStore();
  await cfg.update({
    listeners: {
      ...cfg.value.listeners,
      wyoming: {
        enabled: true,
        lanOptIn: false,
        host: "127.0.0.1",
        port: 0,
        authToken: WYOMING_TOKEN,
      },
    },
  });
  await daemon.syncListenersFromConfig();
  const addr = daemon.getEcosystemHandle()?.wyomingBridge?.address();
  if (!addr) {
    throw new Error(`Wyoming listener did not start: ${daemon.getListenersStatus().wyoming.error}`);
  }
  expect(addr.host).toBe("127.0.0.1");
  const client = new WyomingTcpClient(addr.host, addr.port, { authToken: WYOMING_TOKEN });
  cleanups.push(() => client.close());
  await client.connect();
  return client;
}

interface StandInEars extends HearingTranscriber {
  heard: Float32Array[];
  rests: number;
  /** Set to hold every transcription until `release` is called. */
  hold: boolean;
  release(): void;
  here: boolean;
  /** How many times it was told to let the model go while it was still using it. */
  restsWhileHearing: number;
}

/** Stands in for the Whisper model: answers with what it was given, and reads no file. */
function standInEars(words = "turn on the hangar lights"): StandInEars {
  let waiting: (() => void)[] = [];
  let hearing = 0;
  const ears: StandInEars = {
    heard: [],
    rests: 0,
    restsWhileHearing: 0,
    hold: false,
    here: true,
    release: () => {
      ears.hold = false;
      for (const go of waiting.splice(0)) go();
      waiting = [];
    },
    modelMissing: () => !ears.here,
    transcribe: async (samples) => {
      ears.heard.push(samples);
      hearing += 1;
      try {
        if (ears.hold) await new Promise<void>((resolve) => waiting.push(resolve));
        return words;
      } finally {
        hearing -= 1;
      }
    },
    // As the real one: told to rest while it is hearing, it keeps the model.
    rest: () => {
      if (hearing > 0) ears.restsWhileHearing += 1;
      else ears.rests += 1;
      return Promise.resolve();
    },
  };
  return ears;
}

/** A tone of the given length, as the 16-bit PCM a satellite sends. */
function tone(seconds: number, rate: number, channels = 1): Buffer {
  const frames = Math.round(seconds * rate);
  const samples = new Float32Array(frames * channels);
  for (let frame = 0; frame < frames; frame += 1) {
    const value = 0.5 * Math.sin((2 * Math.PI * 440 * frame) / rate);
    // Two channels carry the tone and its mirror image at half strength: mixed down, a
    // quarter of the tone is left, so a mix that drops a channel shows.
    for (let ch = 0; ch < channels; ch += 1)
      samples[frame * channels + ch] = ch === 0 ? value : -value / 2;
  }
  return floatToPcm16le(samples);
}

/** Records every request made through the global `fetch` and refuses it. */
function recordFetches(): string[] {
  // As in a real install, the model library may fetch (tests/setup.ts forbids it): a fetch
  // started without the user's yes shows up here instead of failing unseen.
  hfEnv.allowRemoteModels = true;
  const urls: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((input: string | URL | Request) => {
    urls.push(input instanceof Request ? input.url : String(input));
    return Promise.reject(new Error("test: no network"));
  });
  return urls;
}

interface AsrInfo {
  installed: boolean;
  models: { name: string; description: string; installed: boolean; languages: string[] }[];
}

async function describedAsr(client: WyomingTcpClient): Promise<AsrInfo> {
  const info = await client.describe();
  const asr = (info.data?.["asr"] as AsrInfo[] | undefined)?.[0];
  if (!asr) throw new Error("The listener described no speech recognition.");
  return asr;
}

describe("her hearing in the headless daemon", () => {
  it("turns a satellite's 16-bit audio into the words in it, at the rate and in the one channel the model needs", async () => {
    const ears = standInEars();
    const daemon = await startDaemon({ hearingOverrides: { transcriber: ears } });
    const client = await satellite(daemon);

    // Opening the listener and describing it heard nothing.
    const asr = await describedAsr(client);
    expect(asr.installed).toBe(true);
    expect(asr.models[0]?.installed).toBe(true);
    expect(asr.models[0]?.description).toMatch(/Whisper/);
    expect(asr.models[0]?.description).not.toMatch(/Moonshine|Qwen/);
    expect(ears.heard).toEqual([]);

    // One second at the rate the model takes: the samples arrive as they were sent.
    const plain = await client.transcribe(tone(1, 16_000));
    expect(plain.type).toBe("transcript");
    expect(plain.data?.["text"]).toBe("turn on the hangar lights");
    expect(ears.heard[0]?.length).toBe(16_000);
    expect(ears.heard[0]?.[9]).toBeCloseTo(0.5 * Math.sin((2 * Math.PI * 440 * 9) / 16_000), 3);

    // Two seconds of 48 kHz stereo: mixed to one channel and brought down to 16 kHz.
    const stereo = await client.transcribe(tone(2, 48_000, 2), {
      rate: 48_000,
      width: 2,
      channels: 2,
    });
    expect(stereo.type).toBe("transcript");
    expect(ears.heard[1]?.length).toBe(32_000);
    expect(ears.heard[1]?.[3]).toBeCloseTo(0.125 * Math.sin((2 * Math.PI * 440 * 3) / 16_000), 3);

    // Too little sound to hold a word is an empty transcript, and the model is not asked.
    const blip = await client.transcribe(Buffer.alloc(320));
    expect(blip.type).toBe("transcript");
    expect(blip.data?.["text"]).toBe("");
    expect(ears.heard.length).toBe(2);
  }, 60_000);

  it("refuses sound it cannot read or that runs too long, with the reason, before the model is asked", async () => {
    const ears = standInEars();
    const daemon = await startDaemon({ hearingOverrides: { transcriber: ears } });
    const client = await satellite(daemon);

    const eightBit = await client.transcribe(Buffer.alloc(16_000), {
      rate: 16_000,
      width: 1,
      channels: 1,
    });
    expect(eightBit.type).toBe("error");
    expect(String(eightBit.data?.["text"])).toMatch(/16-bit/);

    const oddRate = await client.transcribe(tone(1, 16_000), {
      rate: 1_000,
      width: 2,
      channels: 1,
    });
    expect(oddRate.type).toBe("error");
    expect(String(oddRate.data?.["text"])).toMatch(/sample rate/i);

    const long = await client.transcribe(tone(MAX_HEARD_SECONDS + 1, 8_000), {
      rate: 8_000,
      width: 2,
      channels: 1,
    });
    expect(long.type).toBe("error");
    expect(String(long.data?.["text"])).toContain(`${MAX_HEARD_SECONDS} seconds`);

    expect(ears.heard).toEqual([]);
  }, 60_000);

  it("with the speech model not on this computer and its download not allowed, fetches nothing, says why, and does not describe it as installed", async () => {
    const urls = recordFetches();
    // The daemon as it ships: its own transcriber, on a data folder with no model in it.
    const daemon = await startDaemon();
    const client = await satellite(daemon);
    expect(daemon.getConfigStore().value.helperModels.whisper).toBe(false);

    const asr = await describedAsr(client);
    expect(asr.installed).toBe(false);
    expect(asr.models[0]?.installed).toBe(false);

    const refused = await client.transcribe(tone(1, 16_000));
    expect(refused.type).toBe("error");
    const reason = String(refused.data?.["text"]);
    expect(reason).toMatch(/not on this computer/);
    expect(reason).toMatch(/astra models helpers download whisper/);
    expect(urls).toEqual([]);

    // Allowing another helper model changes nothing for this one.
    const cfg = daemon.getConfigStore();
    await cfg.update({ helperModels: { ...cfg.value.helperModels, kokoro: true } });
    expect((await client.transcribe(tone(1, 16_000))).type).toBe("error");
    expect((await describedAsr(client)).installed).toBe(false);
    expect(urls).toEqual([]);
  }, 60_000);

  it("hears one thing at a time, turns more away once enough are waiting, and lets the model go when the daemon stops", async () => {
    const ears = standInEars();
    ears.hold = true;
    const daemon = await startDaemon({ hearingOverrides: { transcriber: ears } });
    const sound = { rate: 16_000, width: 2, channels: 1 };

    const first = daemon.hearSpeech(tone(1, 16_000), sound);
    const queued = Array.from({ length: MAX_WAITING_TO_BE_HEARD }, () =>
      daemon.hearSpeech(tone(1, 16_000), sound),
    );
    await vi.waitFor(() => expect(ears.heard.length).toBe(1));
    // The model is working on the first; the rest wait their turn, and one more is refused.
    await expect(daemon.hearSpeech(tone(1, 16_000), sound)).rejects.toThrow(/still working/);
    expect(ears.heard.length).toBe(1);

    ears.release();
    expect((await first).text).toBe("turn on the hangar lights");
    for (const waiting of queued) expect((await waiting).text).toBe("turn on the hangar lights");
    expect(ears.heard.length).toBe(1 + MAX_WAITING_TO_BE_HEARD);

    expect(ears.rests).toBe(0);
    await daemon.stop();
    expect(ears.rests).toBe(1);
    await expect(daemon.hearSpeech(tone(1, 16_000), sound)).rejects.toThrow(/not running/);
  }, 60_000);

  it("stopped while a stretch is being heard, lets that one finish, hears none of the ones waiting, and only then lets the model go", async () => {
    const ears = standInEars();
    ears.hold = true;
    const daemon = await startDaemon({ hearingOverrides: { transcriber: ears } });
    const sound = { rate: 16_000, width: 2, channels: 1 };

    const beingHeard = daemon.hearSpeech(tone(1, 16_000), sound);
    const waiting = daemon.hearSpeech(tone(1, 16_000), sound);
    // Looked at when the test ends; a refusal before then is not an unhandled one.
    waiting.catch(() => undefined);
    await vi.waitFor(() => expect(ears.heard.length).toBe(1));

    const stopping = daemon.stop();
    // The model is in use: it is not told to go yet, which it would only ignore.
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(ears.rests).toBe(0);

    ears.release();
    await stopping;
    expect((await beingHeard).text).toBe("turn on the hangar lights");
    await expect(waiting).rejects.toThrow(/not running/);
    expect(ears.heard.length).toBe(1);
    // Let go once, after the last use of it, and never asked to while it was hearing.
    expect(ears.rests).toBe(1);
    expect(ears.restsWhileHearing).toBe(0);
  }, 60_000);

  // Stopping writes a file before most of it closes, and on a busy Windows PC that took
  // longer than the 50 ms the test above waits. Her ears close the moment stop() is called,
  // however long the rest takes: the stretch she is on finishes, the next one is not heard.
  it("stops hearing the ones waiting the moment it is told to stop, before any of stopping is done", async () => {
    const ears = standInEars();
    ears.hold = true;
    const daemon = await startDaemon({ hearingOverrides: { transcriber: ears } });
    const sound = { rate: 16_000, width: 2, channels: 1 };

    const beingHeard = daemon.hearSpeech(tone(1, 16_000), sound);
    const waiting = daemon.hearSpeech(tone(1, 16_000), sound);
    waiting.catch(() => undefined);
    await vi.waitFor(() => expect(ears.heard.length).toBe(1));

    const stopping = daemon.stop();
    ears.release();
    expect((await beingHeard).text).toBe("turn on the hangar lights");
    await expect(waiting).rejects.toThrow(/not running/);
    expect(ears.heard.length).toBe(1);
    await stopping;
    expect(ears.rests).toBe(1);
    expect(ears.restsWhileHearing).toBe(0);
  }, 60_000);
});

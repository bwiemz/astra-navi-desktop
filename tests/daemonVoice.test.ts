import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { KokoroTTS } from "kokoro-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WyomingTcpClient, type WyomingEvent } from "../plugins/home-assistant-mqtt/wyoming.ts";
import type { Config } from "../src/core/config.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import {
  KOKORO_BUILT_IN_VOICES,
  MAX_PENDING_SPEECH,
  MAX_SPEECH_CHARS,
  type DaemonVoiceStatus,
} from "../src/core/voice/daemonVoice.ts";
import { ONNX_VOICE_PRESETS } from "../src/core/voice/onnxVoice.ts";
import { AstraDaemon, type AstraDaemonOptions } from "../src/daemon/runtime.ts";
import { STAND_IN_SAMPLE_RATE, standInPcm, standInVoice } from "./helpers/standInVoice.ts";

/**
 * Her voice in the headless daemon, through the daemon itself: a real `AstraDaemon` on a
 * temporary data folder, its real Wyoming listener on 127.0.0.1 with a real Wyoming client,
 * and its RPC (`astra say` is in astraSay.test.ts). The Kokoro model is never loaded: a
 * stand-in takes its place through the seam the other voice tests use (`OnnxVoice`'s
 * `loadEngine`, see helpers/standInVoice.ts), and
 * the tests of the real loader stop before any model file is read. Every request the model
 * library could make goes through the global `fetch`, replaced by a recorder that refuses.
 */

const WYOMING_TOKEN = generateListenerToken();
const SAMPLE_RATE = STAND_IN_SAMPLE_RATE;
const realAllowRemoteModels = hfEnv.allowRemoteModels;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  vi.restoreAllMocks();
  hfEnv.allowRemoteModels = realAllowRemoteModels;
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function startDaemon(options: AstraDaemonOptions = {}): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: options.dataDirOverride ?? (await tempDir("astra-daemon-voice-")),
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...options,
  });
  cleanups.push(() => daemon.stop());
  await daemon.start();
  return daemon;
}

/** Turns the daemon's own Wyoming listener on, on a free loopback port. */
async function openWyoming(daemon: AstraDaemon): Promise<{ host: string; port: number }> {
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
  return addr;
}

async function satellite(addr: { host: string; port: number }): Promise<WyomingTcpClient> {
  const client = new WyomingTcpClient(addr.host, addr.port, { authToken: WYOMING_TOKEN });
  cleanups.push(() => client.close());
  await client.connect();
  return client;
}

async function setVoice(daemon: AstraDaemon, patch: Partial<Config["voice"]>): Promise<void> {
  const cfg = daemon.getConfigStore();
  await cfg.update({ voice: { ...cfg.value.voice, ...patch } });
}

interface RpcAnswer {
  result: unknown;
  events: { event: string; params: unknown }[];
}

async function rpc(
  daemon: AstraDaemon,
  method: string,
  params: Record<string, unknown> = {},
): Promise<RpcAnswer> {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`${method} is not registered`);
  const events: RpcAnswer["events"] = [];
  const result = await handler(params, {
    emitEvent: (event, eventParams) => events.push({ event, params: eventParams }),
  });
  return { result, events };
}

async function voiceStatus(daemon: AstraDaemon): Promise<DaemonVoiceStatus> {
  return (await rpc(daemon, "voice.status")).result as DaemonVoiceStatus;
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

const fromHub = (urls: readonly string[]): string[] =>
  urls.filter((url) => /huggingface\.co|hf\.co/.test(url));

describe("her voice in the headless daemon", () => {
  it("answers a Wyoming client's text with 24 kHz 16-bit mono audio frames, in the voice and at the speed her settings name", async () => {
    const stand = standInVoice();
    const daemon = await startDaemon({ voiceOverrides: { loadEngine: stand.loadEngine } });
    await setVoice(daemon, { name: "af_sky", speed: 1.2 });
    const client = await satellite(await openWyoming(daemon));

    // Starting the daemon and opening the listener loaded nothing.
    expect(stand.loads).toBe(0);
    expect(await voiceStatus(daemon)).toMatchObject({
      enabled: true,
      loaded: false,
      state: "idle",
    });
    expect(stand.loads).toBe(0);

    // What it says it can speak in: the voices that ship with her, English only.
    const info = await client.describe();
    const tts = (info.data?.["tts"] as { voices: { name: string; languages: string[] }[] }[])[0];
    expect(tts?.voices.map((voice) => voice.name)).toEqual(Object.keys(ONNX_VOICE_PRESETS));
    expect(tts?.voices.every((voice) => voice.languages.join() === "en")).toBe(true);
    expect(stand.loads).toBe(0);

    // Text in, frame by frame out.
    client.send({ type: "synthesize", data: { text: "Ready for takeoff. All checks are clear." } });
    const frames: WyomingEvent[] = [];
    do {
      frames.push(await client.nextEvent());
    } while (frames.at(-1)?.type !== "audio-stop" && frames.at(-1)?.type !== "error");
    const format = { rate: SAMPLE_RATE, width: 2, channels: 1 };
    expect(frames.map((frame) => frame.type)).toEqual([
      "audio-start",
      "audio-chunk",
      "audio-chunk",
      "audio-chunk",
      "audio-stop",
    ]);
    expect(frames[0]?.data).toEqual(format);
    const chunks = frames.filter((frame) => frame.type === "audio-chunk");
    for (const chunk of chunks) expect(chunk.data).toEqual(format);
    // Two clauses of 12,000 samples, two bytes a sample, in the bridge's 16 KiB pieces.
    expect(chunks.map((chunk) => chunk.payload?.length)).toEqual([16_384, 16_384, 15_232]);
    const pcm = Buffer.concat(chunks.map((chunk) => chunk.payload ?? Buffer.alloc(0)));
    expect(pcm.equals(standInPcm(12_000, 2))).toBe(true);

    expect(stand.loads).toBe(1);
    expect(stand.said.map((clause) => clause.text)).toEqual([
      "Ready for takeoff.",
      "All checks are clear.",
    ]);
    expect(stand.said.every((clause) => clause.voice === "af_sky")).toBe(true);
    expect(stand.said[0]?.speed).toBeCloseTo(1.2, 6);

    // A satellite may ask for another of her voices by name; the model is not loaded again.
    const bright = await client.synthesize("Good morning.", { name: "bright", language: "en-US" });
    expect(bright.format).toEqual(format);
    expect(bright.audioPcm.equals(standInPcm(12_000))).toBe(true);
    expect(stand.said.at(-1)).toMatchObject({ text: "Good morning.", voice: "af_bella" });
    expect(stand.said.at(-1)?.speed).toBeCloseTo(1.2 * 1.06, 6);
    expect(stand.loads).toBe(1);
  }, 60_000);

  it("shares one loaded voice between requests, and frees it when the daemon stops", async () => {
    const stand = standInVoice();
    const daemon = await startDaemon({ voiceOverrides: { loadEngine: stand.loadEngine } });
    const addr = await openWyoming(daemon);
    const [first, second] = await Promise.all([satellite(addr), satellite(addr)]);

    const [one, two, three] = await Promise.all([
      first.synthesize("One."),
      second.synthesize("Two.", { name: "calm" }),
      rpc(daemon, "voice.say", { text: "Three." }),
    ]);
    expect(one.audioPcm.length).toBe(24_000);
    expect(two.audioPcm.length).toBe(24_000);
    expect(stand.said.map((clause) => clause.text).sort()).toEqual(["One.", "Three.", "Two."]);
    // Three requests, two of them at once over the network: one model behind them all.
    expect(stand.loads).toBe(1);
    expect(stand.disposed).toBe(0);
    expect(await voiceStatus(daemon)).toMatchObject({ loaded: true, state: "loaded" });

    // The RPC returns what was spoken as pieces of the same PCM, and says what they are.
    expect(three.result).toEqual({
      sampleRate: SAMPLE_RATE,
      channels: 1,
      width: 2,
      bytes: 24_000,
      durationMs: 500,
      voice: "af_heart",
    });
    expect(three.events.every((event) => event.event === "voice.audio")).toBe(true);
    const said = Buffer.concat(
      three.events.map((event) =>
        Buffer.from((event.params as { pcm16le: string }).pcm16le, "base64"),
      ),
    );
    expect(said.equals(standInPcm(12_000))).toBe(true);

    await daemon.stop();
    expect(stand.disposed).toBe(1);
    expect(stand.loads).toBe(1);
    // Stopped, she does not speak, and nothing is loaded for the asking.
    await expect(daemon.speak({ text: "Anyone there?" })).rejects.toThrow(/not running/);
    expect(stand.loads).toBe(1);
  }, 60_000);

  it("loads nothing while her voice is off, says so to whoever asks, and frees a loaded voice when it is switched off", async () => {
    const stand = standInVoice();
    const daemon = await startDaemon({ voiceOverrides: { loadEngine: stand.loadEngine } });
    await setVoice(daemon, { speak: "never" });
    const client = await satellite(await openWyoming(daemon));

    await expect(client.synthesize("Hello there.")).rejects.toThrow(/Her voice is switched off/);
    await expect(rpc(daemon, "voice.say", { text: "Hello there." })).rejects.toThrow(
      /Her voice is switched off/,
    );
    expect(await voiceStatus(daemon)).toMatchObject({
      enabled: false,
      loaded: false,
      state: "off",
    });
    expect(stand.loads).toBe(0);
    expect(stand.said).toEqual([]);

    // Switched on, she speaks; switched off again, what was loaded is let go.
    await setVoice(daemon, { speak: "always" });
    expect((await client.synthesize("Hello there.")).audioPcm.length).toBe(24_000);
    expect(stand.loads).toBe(1);
    expect(stand.disposed).toBe(0);

    await setVoice(daemon, { speak: "never" });
    await expect(client.synthesize("Hello again.")).rejects.toThrow(/Her voice is switched off/);
    await vi.waitFor(() => expect(stand.disposed).toBe(1));
    expect(await voiceStatus(daemon)).toMatchObject({ enabled: false, loaded: false });
    expect(stand.loads).toBe(1);
    expect(stand.said.map((clause) => clause.text)).toEqual(["Hello there."]);

    // Switched off while she is mid-sentence: that sentence ends, and the voice goes with it
    // (no quiet while to wait out: this daemon's is her settings' ten minutes).
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const slow = standInVoice({ gate });
    const other = await startDaemon({ voiceOverrides: { loadEngine: slow.loadEngine } });
    const speaking = other.speak({ text: "Still talking." });
    await vi.waitFor(() => expect(slow.said).toHaveLength(1));
    await setVoice(other, { speak: "never" });
    open();
    expect((await speaking).samples.length).toBe(12_000);
    await vi.waitFor(() => expect(slow.disposed).toBe(1));
  }, 60_000);

  it("with the voice model not on this computer and its download not allowed, fetches nothing and says why; with the user's yes it asks the pinned repository", async () => {
    const fetched = recordFetches();
    const daemonFetches: string[] = [];
    const refuse = (input: string | URL | Request): Promise<Response> => {
      daemonFetches.push(input instanceof Request ? input.url : String(input));
      return Promise.reject(new Error("test: no network"));
    };
    const dataDir = await tempDir("astra-daemon-voice-consent-");
    // No stand-in here: the daemon's own loader, with no yes to downloading (the default).
    const daemon = await startDaemon({ dataDirOverride: dataDir, fetchImpl: refuse });
    const client = await satellite(await openWyoming(daemon));

    await expect(client.synthesize("Hello there.")).rejects.toThrow(
      /voice model \(Kokoro-82M, about 92 MB\) is not on this computer, and downloading it from Hugging Face has not been allowed/,
    );
    await expect(daemon.speak({ text: "Hello there." })).rejects.toMatchObject({
      code: "model_not_downloaded",
    });
    expect(await voiceStatus(daemon)).toMatchObject({
      enabled: true,
      model: "Kokoro-82M",
      downloadAllowed: false,
      onDisk: false,
      loaded: false,
      state: "not-downloaded",
    });
    expect(fromHub(fetched)).toEqual([]);
    expect(daemonFetches).toEqual([]);
    const cache = join(dataDir, "models", "speech", "onnx-community", "Kokoro-82M-v1.0-ONNX");
    expect(existsSync(cache)).toBe(false);

    // A copy on disk that does not match its pins is not quietly replaced from the network
    // either: without the yes, the load fails here and nothing is asked of anyone.
    await mkdir(join(cache, "onnx"), { recursive: true });
    for (const file of ["config.json", "tokenizer.json", "tokenizer_config.json"]) {
      await writeFile(join(cache, file), "{}", "utf8");
    }
    await writeFile(join(cache, "onnx", "model_quantized.onnx"), "not a model", "utf8");
    expect(await voiceStatus(daemon)).toMatchObject({ onDisk: true, state: "idle" });
    await expect(daemon.speak({ text: "Hello there." })).rejects.toThrow(
      /downloading onnx-community\/Kokoro-82M-v1\.0-ONNX has not been allowed/,
    );
    expect(fromHub(fetched)).toEqual([]);
    expect(daemonFetches).toEqual([]);
    expect(await voiceStatus(daemon)).toMatchObject({ loaded: false });

    // The hook is a live one: answering yes makes the same loader ask the pinned repository
    // (the recorder refuses, so nothing leaves and nothing loads).
    const allowed = await startDaemon({
      fetchImpl: refuse,
      voiceOverrides: { mayDownload: () => true },
    });
    expect(await voiceStatus(allowed)).toMatchObject({ downloadAllowed: true, state: "idle" });
    await expect(allowed.speak({ text: "Hello there." })).rejects.toThrow();
    expect(fromHub(fetched).length).toBeGreaterThan(0);
    for (const url of fromHub(fetched)) {
      expect(url).toMatch(
        /^https:\/\/huggingface\.co\/onnx-community\/Kokoro-82M-v1\.0-ONNX\/resolve\/[0-9a-f]{40}\//,
      );
    }
    expect(daemonFetches).toEqual([]);

    // In the daemon as it ships, that yes is the user's own for this model
    // (`helperModels.kokoro`), and a yes to another helper model is not one.
    const asShipped = await startDaemon({ fetchImpl: refuse });
    const settings = asShipped.getConfigStore();
    await settings.update({ helperModels: { ...settings.value.helperModels, whisper: true } });
    expect(await voiceStatus(asShipped)).toMatchObject({ downloadAllowed: false });
    const before = fromHub(fetched).length;
    await expect(asShipped.speak({ text: "Hello there." })).rejects.toMatchObject({
      code: "model_not_downloaded",
    });
    expect(fromHub(fetched).length).toBe(before);
    await settings.update({ helperModels: { ...settings.value.helperModels, kokoro: true } });
    expect(await voiceStatus(asShipped)).toMatchObject({ downloadAllowed: true });
    await expect(asShipped.speak({ text: "Hello there." })).rejects.toThrow();
    expect(fromHub(fetched).length).toBeGreaterThan(before);
    expect(daemonFetches).toEqual([]);
  }, 60_000);

  it("speaks only in the voices that ship with her: any other name, and anything but text, voice and language, is refused before a model is loaded", async () => {
    const stand = standInVoice();
    const daemon = await startDaemon({ voiceOverrides: { loadEngine: stand.loadEngine } });
    const client = await satellite(await openWyoming(daemon));

    // "perky" is a reference clip of the Python voice; "jf_alpha" has a data file in the
    // package but is not a voice the library speaks; the rest name files and object members.
    for (const name of [
      "perky",
      "my-own-voice.wav",
      "../../etc/passwd",
      "jf_alpha",
      "constructor",
    ]) {
      await expect(client.synthesize("Hello.", { name })).rejects.toThrow(
        /is not one of her voices\. She speaks only in the voices that ship with her/,
      );
    }
    await expect(
      rpc(daemon, "voice.say", { text: "Hello.", referenceAudio: "AAAA", referenceText: "hi" }),
    ).rejects.toThrow(
      /takes "text", "voice" and "language" only \(not "referenceAudio", "referenceText"\)/,
    );
    await expect(
      rpc(daemon, "voice.say", { text: "Hello.", voice: { reference: "clip.wav" } }),
    ).rejects.toThrow(/"voice" must be the name of one of her voices/);

    // Settings that name a voice she does not have are refused, not swapped for another.
    await setVoice(daemon, { design: "perky", name: "sweet" });
    await expect(client.synthesize("Hello.")).rejects.toThrow(
      /The voice in her settings \("sweet"\) is not one of her voices/,
    );
    expect(await voiceStatus(daemon)).toMatchObject({ voice: null });
    expect(stand.loads).toBe(0);
    expect(stand.said).toEqual([]);

    // As in the desktop app, a designed-voice name that is also an ONNX voice comes first.
    await setVoice(daemon, { design: "bright", name: "af_heart" });
    expect(await voiceStatus(daemon)).toMatchObject({ voice: "bright" });
    await client.synthesize("Hello.");
    expect(stand.said.at(-1)?.voice).toBe("af_bella");

    // The list of built-in voices is the library's own, each with its data inside the package.
    const library = Object.getOwnPropertyDescriptor(KokoroTTS.prototype, "voices")?.get?.call(
      undefined,
    ) as Record<string, unknown>;
    expect([...KOKORO_BUILT_IN_VOICES].sort()).toEqual(Object.keys(library).sort());
    for (const voice of KOKORO_BUILT_IN_VOICES) {
      expect(
        existsSync(join(process.cwd(), "node_modules", "kokoro-js", "voices", `${voice}.bin`)),
      ).toBe(true);
    }
    for (const preset of Object.values(ONNX_VOICE_PRESETS)) {
      expect(KOKORO_BUILT_IN_VOICES).toContain(preset.kokoroVoice);
    }
  }, 60_000);

  it("speaks English only: another language is refused with the reason, whether her settings or the request name it", async () => {
    const stand = standInVoice();
    const daemon = await startDaemon({ voiceOverrides: { loadEngine: stand.loadEngine } });
    const client = await satellite(await openWyoming(daemon));

    await expect(client.synthesize("こんにちは。", { language: "ja" })).rejects.toThrow(
      /speaks English only, so she cannot speak 日本語 here/,
    );
    await expect(client.synthesize("Hello.", { language: "tlh" })).rejects.toThrow(
      /no voice for the language "tlh"/,
    );
    await daemon.getConfigStore().update({ language: "ja" });
    await expect(client.synthesize("こんにちは。")).rejects.toThrow(/speaks English only/);
    expect(stand.loads).toBe(0);

    // English asked for by name is still spoken while her own language is Japanese.
    expect((await client.synthesize("Hello.", { language: "en_GB" })).audioPcm.length).toBe(24_000);
  }, 60_000);

  it("refuses over-long text before loading, stops when the speech passes the listener's size cap, ends with a cancelled request, and does not queue without end", async () => {
    // 5,000,000 silent samples a clause: the second clause takes the speech past the bridge's 16 MiB
    // without spending >5s in pitch autocorrelation racing WyomingTcpClient's 5s event timeout.
    const long = standInVoice({ samplesPerClause: 5_000_000, silent: true });
    const daemon = await startDaemon({ voiceOverrides: { loadEngine: long.loadEngine } });
    const client = await satellite(await openWyoming(daemon));

    await expect(daemon.speak({ text: "a".repeat(MAX_SPEECH_CHARS + 1) })).rejects.toMatchObject({
      code: "text_too_long",
    });
    await expect(daemon.speak({ text: "   " })).rejects.toMatchObject({ code: "empty_text" });
    expect(long.loads).toBe(0);

    await expect(client.synthesize("One. Two. Three. Four.")).rejects.toThrow(
      /too long to speak in one request \(more than about 349 seconds of speech\)/,
    );
    // It stopped at the clause that passed the cap; the rest was never spoken.
    expect(long.said.map((clause) => clause.text)).toEqual(["One.", "Two."]);

    // A request that ends (here, when its first clause is done) stops there too.
    const ending = new AbortController();
    const brief = standInVoice({ onSaid: () => ending.abort() });
    const other = await startDaemon({ voiceOverrides: { loadEngine: brief.loadEngine } });
    await expect(
      other.speak({ text: "One. Two. Three.", signal: ending.signal }),
    ).rejects.toMatchObject({ code: "cancelled" });
    expect(brief.said.map((clause) => clause.text)).toEqual(["One."]);

    // Text the model makes no sound for is a failure, not an empty sound that looks like success.
    const mute = standInVoice({ samplesPerClause: 0 });
    const quiet = await startDaemon({ voiceOverrides: { loadEngine: mute.loadEngine } });
    await expect(quiet.speak({ text: "..." })).rejects.toThrow(/nothing in that text to speak/);

    // One speaking and the rest waiting, up to the limit; one more is refused, not queued.
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const slow = standInVoice({ gate });
    const busy = await startDaemon({ voiceOverrides: { loadEngine: slow.loadEngine } });
    const waiting = [busy.speak({ text: "Request 1." })];
    await vi.waitFor(() => expect(slow.said).toHaveLength(1));
    for (let n = 2; n <= MAX_PENDING_SPEECH; n += 1) {
      waiting.push(busy.speak({ text: `Request ${n}.` }));
    }
    await expect(busy.speak({ text: "One too many." })).rejects.toMatchObject({ code: "busy" });
    open();
    const spoken = await Promise.all(waiting);
    expect(spoken).toHaveLength(MAX_PENDING_SPEECH);
    // In the order they came, one at a time, on the one model.
    expect(slow.said.map((clause) => clause.text)).toEqual(
      Array.from({ length: MAX_PENDING_SPEECH }, (_unused, n) => `Request ${n + 1}.`),
    );
    expect(slow.loads).toBe(1);
  }, 60_000);

  it("frees the voice after a quiet while and loads it again for the next request", async () => {
    const stand = standInVoice();
    const daemon = await startDaemon({
      voiceOverrides: { loadEngine: stand.loadEngine, idleRestMs: 40 },
    });
    await daemon.speak({ text: "Hello." });
    expect(stand.loads).toBe(1);
    await vi.waitFor(() => expect(stand.disposed).toBe(1), { timeout: 5_000 });
    expect(await voiceStatus(daemon)).toMatchObject({ loaded: false, state: "idle" });

    await daemon.speak({ text: "Hello again." });
    expect(stand.loads).toBe(2);
    await daemon.stop();
    expect(stand.disposed).toBe(2);
  }, 60_000);
});

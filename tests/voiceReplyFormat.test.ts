import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleVoiceStreamTurn } from "../src/core/station/handoffAndContinuity.ts";
import type { StationDeps } from "../src/core/station/types.ts";
import {
  decodeVoiceAudioFrame,
  encodeVoiceAudioFrame,
  StationVoiceStreamServer,
  VOICE_REPLY_AHEAD_MS,
  WsFrameDecoder,
  type VoiceStreamTurnContext,
  type VoiceStreamTurnResult,
} from "../src/core/stationVoiceStream.ts";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { createPhoneDuplexVoiceSynthesizer } from "../src/core/voice/phoneDuplexBridge.ts";
import { ThinkerTalkerDuplexCoordinator } from "../src/core/voice/thinkerTalkerDuplex.ts";

const TONE_HZ = 440;
const VOICE_RATE = 24_000;
const TONE_SECONDS = 0.5;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** A voice that says every sentence as half a second of one tone, so a wrong rate is heard. */
function toneVoice(): VoiceBackend {
  const samples = Float32Array.from(
    { length: VOICE_RATE * TONE_SECONDS },
    (_, i) => 0.3 * Math.sin((2 * Math.PI * TONE_HZ * i) / VOICE_RATE),
  );
  return {
    label: "tone",
    supports: () => true,
    warm: async () => undefined,
    synthesize: async () => ({ samples, sampleRate: VOICE_RATE }),
    rest: async () => undefined,
    dispose: async () => undefined,
  };
}

/** What a client hears when it plays `payload` as the PCM16 it was told it is. */
function heard(payload: Buffer, sampleRate: number): { hz: number; seconds: number; loudest: number } {
  const count = Math.floor(payload.length / 2);
  let rises = 0;
  let loudest = 0;
  for (let i = 0; i < count; i += 1) {
    const sample = payload.readInt16LE(i * 2);
    loudest = Math.max(loudest, Math.abs(sample) / 32_768);
    if (i > 0 && payload.readInt16LE((i - 1) * 2) < 0 && sample >= 0) rises += 1;
  }
  const seconds = count / sampleRate;
  return { hz: rises / seconds, seconds, loudest };
}

type Turn = (ctx: VoiceStreamTurnContext) => Promise<VoiceStreamTurnResult | undefined>;

function voiceServer(onTurn: Turn): StationVoiceStreamServer {
  return new StationVoiceStreamServer({
    authenticateUpgrade: () => ({
      ok: true,
      device: { id: "d1", name: "Phone", pairedAt: "", lastSeenAt: null },
      ownerKey: "owner",
      session: "s1",
    }),
    isSessionAlive: () => true,
    isHandsOff: () => false,
    isGameActive: () => false,
    onTurn,
  });
}

interface Heard {
  started: Record<string, unknown>;
  end: Record<string, unknown>;
  audio: Buffer[];
}

/** One turn of a phone that opens it with `start`, over a real WebSocket. */
async function oneTurn(onTurn: Turn, start: Record<string, unknown>): Promise<Heard> {
  const voice = voiceServer(onTurn);
  const http = createServer();
  http.on("upgrade", (request, socket, head) => voice.handleUpgrade(request, socket, head));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    voice.dropAll("test-over");
    http.close();
  });
  const { port } = http.address() as AddressInfo;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/voice/stream`);
  ws.binaryType = "arraybuffer";
  cleanups.push(() => ws.close());
  const audio: Buffer[] = [];
  let started: Record<string, unknown> = {};
  return new Promise((resolve, reject) => {
    ws.addEventListener("error", () => reject(new Error("the socket failed")));
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ type: "start", ...start }));
      ws.send(JSON.stringify({ type: "end", transcript: "how are you" }));
    });
    ws.addEventListener("message", (event: { data: string | ArrayBuffer }) => {
      if (typeof event.data !== "string") {
        audio.push(Buffer.from(event.data));
        return;
      }
      const message = JSON.parse(event.data) as Record<string, unknown>;
      if (message["type"] === "started") started = message;
      if (message["type"] === "reply-end") resolve({ started, end: message, audio });
    });
  });
}

/**
 * The PC's own way from the words to the sound: the turn handler and the duplex voice. `page` gets
 * what is sent to the conversation the phone shows.
 */
function herReply(page: unknown[] = []): Turn {
  const coordinator = new ThinkerTalkerDuplexCoordinator({ enabled: true, voiceBackend: toneVoice() });
  const deps: Partial<StationDeps> = {
    onPtt: async () => ({ reply: "I am fine. And you?" }),
    synthesizeVoiceReply: createPhoneDuplexVoiceSynthesizer({ getCoordinator: () => coordinator }),
  };
  return (ctx) =>
    handleVoiceStreamTurn(
      {
        deps: deps as StationDeps,
        broadcast: (event) => void page.push(event),
        broadcastToTarget: (event) => void page.push(event),
      },
      ctx,
    );
}

const OPUS = { codec: "opus", sampleRate: 48_000, frameMs: 20 };
const PCM = { codec: "pcm16", sampleRate: 16_000, frameMs: 20 };
const ASKS = { replyCodec: "pcm16", replySampleRate: 24_000 };

describe("the sound of a reply is what the station says it is", () => {
  it.each([
    { name: "a phone that sends Opus and asks", start: { ...OPUS, ...ASKS, raw: true }, rate: 24_000 },
    { name: "a phone that sends PCM16 and asks", start: { ...PCM, ...ASKS, raw: true }, rate: 24_000 },
    {
      name: "a phone that asks for another rate",
      start: { ...OPUS, replyCodec: "pcm16", replySampleRate: 48_000, raw: true },
      rate: 48_000,
    },
    {
      name: "a phone that asks for a rate nobody offers",
      start: { ...OPUS, replyCodec: "pcm16", replySampleRate: 44_100, raw: true },
      rate: 24_000,
    },
    { name: "an installed app that sends PCM16", start: { ...PCM, raw: true }, rate: 16_000 },
  ])("$name hears the tone at its pitch", async ({ start, rate }) => {
    const { started, audio, end } = await oneTurn(herReply(), start);
    expect(started["replyCodec"]).toBe("pcm16");
    expect(started["replySampleRate"]).toBe(rate);
    const tone = heard(Buffer.concat(audio), rate);
    expect(tone.hz).toBeGreaterThan(TONE_HZ * 0.97);
    expect(tone.hz).toBeLessThan(TONE_HZ * 1.03);
    expect(tone.seconds).toBeCloseTo(2 * TONE_SECONDS, 1);
    expect(tone.loudest).toBeCloseTo(0.3, 1);
    expect(end["reply"]).toBe("I am fine. And you?");
  });

  it("an installed app that sends Opus gets no sound it would decode as Opus", async () => {
    const page: unknown[] = [];
    const { started, audio, end } = await oneTurn(herReply(page), { ...OPUS, raw: true });
    expect(started["replyCodec"]).toBeUndefined();
    expect(audio).toEqual([]);
    expect(end["reply"]).toBe("I am fine. And you?");
    // That app drops the words of `reply-end`: the conversation is where they can be read.
    expect(page).toContainEqual({ type: "text", delta: "I am fine. And you?" });
  });

  it.each([
    { name: "Opus", start: OPUS, rate: 48_000 },
    { name: "PCM16", start: PCM, rate: 16_000 },
    { name: "Opus and asks", start: { ...OPUS, ...ASKS }, rate: 24_000 },
  ])("a framed client that sends $name reads PCM16 on every frame", async ({ start, rate }) => {
    const { audio } = await oneTurn(herReply(), { ...start, raw: false });
    const frames = audio.map((payload) => decodeVoiceAudioFrame(payload, "opus", 0, false, 0));
    expect(frames.length).toBeGreaterThan(10);
    expect(new Set(frames.map((frame) => frame.codec))).toEqual(new Set(["pcm16"]));
    const tone = heard(Buffer.concat(frames.map((frame) => frame.payload)), rate);
    expect(tone.hz).toBeGreaterThan(TONE_HZ * 0.97);
    expect(tone.hz).toBeLessThan(TONE_HZ * 1.03);
  });

  it("a turn handler that makes something else than was named is not sent to a raw client", async () => {
    const packet = Buffer.from([0xf8, 0xff, 0xfe]);
    const opusVoice: Turn = async () => ({ reply: "Hi.", codec: "opus", audioChunks: [packet] });
    expect((await oneTurn(opusVoice, { ...OPUS, ...ASKS, raw: true })).audio).toEqual([]);
    // One that was named nothing takes Opus, which is what it sends itself.
    expect((await oneTurn(opusVoice, { ...OPUS, raw: true })).audio).toEqual([packet]);
    const framed = await oneTurn(opusVoice, { ...OPUS, raw: false });
    expect(framed.audio).toEqual([encodeVoiceAudioFrame("opus", 0, packet)]);
  });
});

/** The station's end of a connection whose other side takes only what `letThrough` allows. */
class SlowPhone extends Duplex {
  readonly got: Buffer[] = [];
  private readonly held: Array<{ chunk: Buffer; done: () => void }> = [];

  constructor() {
    super({ highWaterMark: 1024 });
  }

  override _read(): void {}

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void): void {
    this.held.push({ chunk, done });
  }

  letThrough(): boolean {
    const next = this.held.shift();
    if (!next) return false;
    this.got.push(next.chunk);
    next.done();
    return true;
  }

  messages(): Array<{ opcode: number; payload: Buffer }> {
    const all = Buffer.concat(this.got);
    const decoder = new WsFrameDecoder({ maxFrameBytes: 1024 * 1024, requireMasked: false });
    return decoder.push(all.subarray(all.indexOf("\r\n\r\n") + 4)).messages;
  }
}

function maskedText(body: Record<string, unknown>): Buffer {
  const payload = Buffer.from(JSON.stringify(body), "utf8");
  // A mask of zeros is a mask.
  return Buffer.concat([Buffer.from([0x81, 0x80 | payload.length, 0, 0, 0, 0]), payload]);
}

/** Starts a raw PCM16 turn at 24 kHz on a phone that is slow to take its reply. */
function slowTurn(onTurn: Turn): SlowPhone {
  const voice = voiceServer(onTurn);
  const phone = new SlowPhone();
  cleanups.push(() => {
    voice.dropAll("test-over");
    phone.destroy();
  });
  const request = {
    url: "/api/voice/stream",
    method: "GET",
    headers: {
      upgrade: "websocket",
      connection: "Upgrade",
      "sec-websocket-version": "13",
      "sec-websocket-key": Buffer.alloc(16, 1).toString("base64"),
    },
  } as unknown as IncomingMessage;
  voice.handleUpgrade(request, phone, Buffer.alloc(0));
  phone.push(maskedText({ type: "start", ...PCM, ...ASKS, raw: true }));
  phone.push(maskedText({ type: "end", transcript: "go on" }));
  return phone;
}

describe("the words of a reply on their way to the talker", () => {
  it("come out as they went in when a talker joins the pieces again", async () => {
    const streams: AsyncIterable<string>[] = [];
    const coordinator = {
      getStatus: () => ({ enabled: true, realTtsBackendAvailable: true }),
      streamThinkerToTalker: (input: { tokenStream: AsyncIterable<string> }) => {
        streams.push(input.tokenStream);
        return Promise.resolve();
      },
    } as unknown as ThinkerTalkerDuplexCoordinator;
    const synthesize = createPhoneDuplexVoiceSynthesizer({ getCoordinator: () => coordinator });
    const text = "Dr. Smith called at 3 p.m. about it, e.g. the tests.  Call back?\nNow!";
    await synthesize(text, {
      codec: "pcm16",
      sampleRate: 24_000,
      frameMs: 20,
      preferZeroVramTts: false,
      signal: new AbortController().signal,
    });
    const pieces: string[] = [];
    for await (const piece of streams[0] ?? []) pieces.push(piece);
    expect(pieces.join("")).toBe(text);
    expect(pieces.length).toBeGreaterThan(2);
  });
});

describe("a reply leaves for the phone as fast as it is heard and taken", () => {
  const CHUNK = Buffer.alloc(4_800, 1);
  const CHUNK_MS = 100;

  function longReply(chunks: number): { turn: Turn; made: () => number } {
    let made = 0;
    function* audio(): Generator<Buffer> {
      while (made < chunks) {
        made += 1;
        yield CHUNK;
      }
    }
    return { turn: async () => ({ codec: "pcm16", audioChunks: audio() }), made: () => made };
  }

  it("is never sent more than its lead before its time", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { turn, made } = longReply(100);
    const phone = slowTurn(turn);
    const run = async (ms: number): Promise<void> => {
      for (let at = 0; at < ms; at += 10) {
        await vi.advanceTimersByTimeAsync(10);
        while (phone.letThrough());
      }
    };
    await run(100);
    const lead = VOICE_REPLY_AHEAD_MS / CHUNK_MS;
    expect(made()).toBeGreaterThanOrEqual(lead);
    expect(made()).toBeLessThanOrEqual(lead + 3);
    await run(3_000);
    expect(made()).toBeLessThanOrEqual(lead + 33);
    expect(made()).toBeGreaterThanOrEqual(lead + 28);
    await run(6_000);
    const audio = phone.messages().filter((message) => message.opcode === 0x2);
    expect(audio.length).toBe(100);
    expect(phone.messages().at(-1)?.payload.toString()).toContain("reply-end");
  });

  it("waits for a slow connection, where it used to end the call", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const packet = Buffer.alloc(40_000, 1);
    // Named as one short frame each, so only the connection holds them up.
    const phone = slowTurn(async (ctx) => {
      for (let i = 0; i < 2; i += 1) ctx.sendAudioChunk(packet);
      return { codec: "pcm16", audioChunks: Array.from({ length: 20 }, () => packet) };
    });
    for (let at = 0; at < 60_000; at += 100) {
      await vi.advanceTimersByTimeAsync(100);
      phone.letThrough();
    }
    while (phone.letThrough());
    const messages = phone.messages();
    expect(messages.filter((message) => message.opcode === 0x2).length).toBe(22);
    expect(messages.at(-1)?.payload.toString()).toContain("reply-end");
    expect(messages.some((message) => message.opcode === 0x8)).toBe(false);
  });

  it("gives up on a phone that takes nothing any more", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const packet = Buffer.alloc(60_000, 1);
    const phone = slowTurn(async () => ({
      codec: "pcm16",
      audioChunks: Array.from({ length: 20 }, () => packet),
    }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(phone.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(phone.destroyed).toBe(true);
  });

  it("stops at once when he speaks into it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { turn, made } = longReply(100);
    const phone = slowTurn(turn);
    await vi.advanceTimersByTimeAsync(50);
    while (phone.letThrough());
    const before = made();
    phone.push(maskedText({ type: "interrupt" }));
    await vi.advanceTimersByTimeAsync(5_000);
    while (phone.letThrough());
    const messages = phone.messages();
    expect(made()).toBeLessThanOrEqual(before + 1);
    expect(messages.at(-1)?.payload.toString()).toContain('"interrupted"');
  });
});

const JAVA = "phone-app/java/app/astranavi/station";

/** Plays through the phone's own class with an output that records, on a real thread. */
const HARNESS = `
package app.astranavi.station;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

public final class ReplyPlayerHarness {
    static final class Speaker implements ReplyPlayer.Output {
        final int rate;
        final StringBuilder heard = new StringBuilder();
        volatile CountDownLatch full;
        volatile boolean breaks;
        int flushed;
        boolean released;
        int longest;
        Speaker(int rate) { this.rate = rate; }
        @Override public int write(byte[] pcm, int offset, int length) {
            CountDownLatch wait = full;
            if (wait != null) {
                try { wait.await(5, TimeUnit.SECONDS); } catch (InterruptedException e) { return -1; }
            }
            if (breaks) throw new IllegalStateException("headset gone");
            longest = Math.max(longest, length);
            int taken = Math.min(length, 700) / 2 * 2;
            synchronized (heard) { for (int i = 0; i < taken; i += 2) heard.append((char) pcm[offset + i]); }
            return taken;
        }
        @Override public void flush() { flushed += 1; synchronized (heard) { heard.append('|'); } }
        @Override public void release() { released = true; }
        String text() { synchronized (heard) { return heard.toString(); } }
    }

    static final List<Speaker> speakers = new ArrayList<>();

    static ReplyPlayer.Output open(int rate) {
        Speaker s = new Speaker(rate);
        synchronized (speakers) { speakers.add(s); }
        return s;
    }

    static Speaker speaker(int index) throws InterruptedException {
        for (int i = 0; i < 1000; i++) {
            synchronized (speakers) { if (speakers.size() > index) return speakers.get(index); }
            Thread.sleep(5);
        }
        throw new AssertionError("no speaker " + index);
    }

    static byte[] frame(char c, int samples) {
        byte[] b = new byte[samples * 2];
        java.util.Arrays.fill(b, (byte) c);
        return b;
    }

    static void until(java.util.function.BooleanSupplier ok, String what) throws InterruptedException {
        for (int i = 0; i < 1000; i++) { if (ok.getAsBoolean()) return; Thread.sleep(5); }
        throw new AssertionError(what);
    }

    static void check(boolean ok, String what) { if (!ok) throw new AssertionError(what); }

    static String repeat(char c, int n) { return String.valueOf(c).repeat(n); }

    public static void main(String[] args) throws Exception {
        ReplyPlayer player = new ReplyPlayer(ReplyPlayerHarness::open);
        // Handing over never waits, though the speaker takes nothing: this is the network thread.
        player.play(frame('a', 480), 24000);
        Speaker first = speaker(0);
        CountDownLatch blocked = new CountDownLatch(1);
        first.full = blocked;
        long began = System.nanoTime();
        StringBuilder all = new StringBuilder(repeat('a', 480));
        for (int i = 0; i < 200; i++) {
            char c = (char) ('b' + i % 20);
            player.play(frame(c, 480), 24000);
            all.append(repeat(c, 480));
        }
        check(System.nanoTime() - began < 1_000_000_000L, "handing over waited");
        first.full = null;
        blocked.countDown();
        until(() -> first.text().length() == all.length(), "frames were lost: " + first.text().length());
        check(first.text().equals(all.toString()), "frames out of order");
        check(first.longest <= 960, "a cut would wait for " + first.longest + " bytes");

        // Cut while the speaker is busy and more waits: nothing from before is heard after it.
        CountDownLatch busy = new CountDownLatch(1);
        first.full = busy;
        for (int i = 0; i < 50; i++) player.play(frame('x', 4800), 24000);
        Thread.sleep(50);
        new Thread(() -> { try { Thread.sleep(50); } catch (InterruptedException e) { return; } first.full = null; busy.countDown(); }).start();
        player.cut();
        player.play(frame('y', 480), 24000);
        until(() -> first.text().endsWith(repeat('y', 480)), "silent after a cut");
        String after = first.text().substring(first.text().indexOf('|'));
        check(after.equals("|" + repeat('y', 480)), "heard after the cut: " + after.length());
        check(!first.released, "a cut keeps the output for the next reply");

        // Another rate gets another output, never the wrong pitch.
        player.play(frame('z', 160), 16000);
        Speaker second = speaker(1);
        until(() -> second.text().length() == 160, "second rate not played");
        check(second.rate == 16000 && first.rate == 24000 && first.released, "rate " + second.rate);

        // A headset that goes takes one frame with it, not her voice.
        second.breaks = true;
        player.play(frame('p', 160), 16000);
        until(() -> second.released, "broken output kept");
        player.play(frame('q', 160), 16000);
        Speaker third = speaker(2);
        until(() -> third.text().equals(repeat('q', 160)), "silent after a broken output");

        player.close();
        check(third.released, "close keeps the output");
        player.play(frame('r', 160), 16000);
        Thread.sleep(30);
        synchronized (speakers) { check(speakers.size() == 3, "played after close"); }
        System.out.println("REPLY_PLAYER_OK");
    }
}
`;

function onPath(program: string): boolean {
  try {
    execFileSync(program, ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("the Android app plays a reply as what it is told", () => {
  it.skipIf(!onPath("javac") || !onPath("java"))(
    "queues every frame, is cut at once, and never plays at another rate",
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "astra-reply-player-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const out = join(dir, "out");
      await mkdir(out);
      const harness = join(dir, "ReplyPlayerHarness.java");
      await writeFile(harness, HARNESS);
      const source = join(process.cwd(), JAVA, "ReplyPlayer.java");
      expect(existsSync(source)).toBe(true);
      execFileSync("javac", ["--release", "17", "-Xlint:all", "-Werror", "-d", out, source, harness], {
        stdio: "pipe",
      });
      const said = execFileSync("java", ["-cp", out, "app.astranavi.station.ReplyPlayerHarness"], {
        encoding: "utf8",
        stdio: "pipe",
      });
      expect(said).toContain("REPLY_PLAYER_OK");
    },
    60_000,
  );

  it("asks for the codec, reads it from the answer, and never guesses it from what it sends", async () => {
    const source = await readFile(join(process.cwd(), JAVA, "OpusVoiceStreamClient.java"), "utf8");
    expect(source).toContain('.put("replyCodec", "pcm16")');
    expect(source).toContain('.put("replySampleRate", REPLY_SAMPLE_RATE)');
    expect(source).toContain('obj.optString("replyCodec", "")');
    expect(source).toContain('obj.optInt("replySampleRate", 0)');
    const incoming = source.slice(source.indexOf("private void handleIncomingAudioFrame"));
    const body = incoming.slice(0, incoming.indexOf("\n    }\n"));
    expect(body).toContain("replyCodec");
    expect(body).not.toContain("activeCodec");
    // The thread that reads the network must never wait for, or drop frames at, the speaker.
    expect(source).not.toContain("WRITE_NON_BLOCKING");
  });
});

describe("the iPhone and the web page play a reply as what they are told", () => {
  it("the iPhone app decodes by the format that comes with the sound", async () => {
    const app = join(process.cwd(), "ios-app/Sources");
    const client = await readFile(join(app, "AstraStationCore/VoiceStreamClient.swift"), "utf8");
    const engine = await readFile(join(app, "AstraStation/OpusAudioEngine.swift"), "utf8");
    expect(client).toContain("case audioChunk(Data, VoiceReplyFormat)");
    expect(client).toContain('obj["replyCodec"] as? String');
    expect(client).toContain('obj["replySampleRate"] as? Int');
    expect(client).toMatch(/if !audioPayload\.isEmpty, let replyFormat \{/);
    expect(engine).toMatch(/switch format\.codec \{\s*case \.opus:\s*enqueueOpusPlayback\(audio\)\s*case \.pcm16:/);
  });

  it("the web page plays at the rate of the answer", async () => {
    const page = await readFile(
      join(process.cwd(), "src/core/stationPageScript/voiceAndOutbox.ts"),
      "utf8",
    );
    expect(page).toContain("createBuffer(1, sampleCount, voiceReplyRate)");
    expect(page).toContain("voiceReplyRate = msg.replySampleRate");
  });
});

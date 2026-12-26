import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  WyomingTcpClient,
  type WyomingEvent,
} from "../plugins/home-assistant-mqtt/wyoming.ts";
import { generateListenerToken } from "../src/core/listenerSecurity.ts";
import { SpeechFrames } from "../src/core/wyomingMultiRoom/speechFrames.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { standInPcm, standInVoice } from "./helpers/standInVoice.ts";

const TOKEN = generateListenerToken();
const FORMAT = { rate: 24_000, width: 2, channels: 1 };
const FIRST = "The kettle is on.";
const SECOND = "It will be ready in a moment.";
const THIRD = "Shall I bring you a cup?";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function door(): { opened: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

type StandIn = ReturnType<typeof standInVoice>;

async function startDaemon(stand: StandIn): Promise<AstraDaemon> {
  const dir = await mkdtemp(join(tmpdir(), "astra-speech-as-made-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    voiceOverrides: { loadEngine: stand.loadEngine },
  });
  cleanups.push(() => daemon.stop());
  await daemon.start();
  return daemon;
}

async function satellite(daemon: AstraDaemon): Promise<WyomingTcpClient> {
  const config = daemon.getConfigStore();
  if (!config.value.listeners.wyoming.enabled) {
    await config.update({
      listeners: {
        ...config.value.listeners,
        wyoming: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0, authToken: TOKEN },
      },
    });
    await daemon.syncListenersFromConfig();
  }
  const address = daemon.getEcosystemHandle()?.wyomingBridge?.address();
  if (!address) throw new Error("the Wyoming listener did not start");
  const client = new WyomingTcpClient(address.host, address.port, { authToken: TOKEN });
  await client.connect();
  cleanups.push(() => client.close());
  return client;
}

function say(
  daemon: AstraDaemon,
  text: string,
): { events: Buffer[]; done: Promise<Record<string, unknown>> } {
  const handler = daemon.getRegisteredRpcHandler("voice.say");
  if (!handler) throw new Error("voice.say is not registered");
  const events: Buffer[] = [];
  const done = Promise.resolve(
    handler(
      { text },
      {
        emitEvent: (event, params) => {
          if (event !== "voice.audio") return;
          events.push(Buffer.from((params as { pcm16le: string }).pcm16le, "base64"));
        },
      },
    ),
  ) as Promise<Record<string, unknown>>;
  return { events, done };
}

describe("speech is given out while the rest of it is made", () => {
  it("a satellite hears the first sentence before the second exists, and all of it in the end", async () => {
    const later = door();
    const stand = standInVoice({ samplesPerClause: 12_000, gates: { [SECOND]: later.opened } });
    const client = await satellite(await startDaemon(stand));
    client.send({ type: "synthesize", data: { text: `${FIRST} ${SECOND}` } });

    const first: WyomingEvent[] = [];
    while (first.reduce((sum, frame) => sum + (frame.payload?.length ?? 0), 0) < 24_000) {
      first.push(await client.nextEvent());
    }
    expect(first[0]).toMatchObject({ type: "audio-start", data: FORMAT });
    expect(Buffer.concat(first.map((frame) => frame.payload ?? Buffer.alloc(0)))).toEqual(
      standInPcm(12_000),
    );
    later.open();
    const rest: WyomingEvent[] = [];
    do rest.push(await client.nextEvent());
    while (rest.at(-1)?.type === "audio-chunk");
    expect(rest.at(-1)?.type).toBe("audio-stop");
    expect(Buffer.concat(rest.map((frame) => frame.payload ?? Buffer.alloc(0)))).toEqual(
      standInPcm(12_000),
    );
    // The connection is in step again: the next answer is a whole one.
    expect((await client.synthesize(THIRD)).audioPcm).toEqual(standInPcm(12_000));
  }, 60_000);

  it("a satellite that leaves does not keep her speaking to nobody", async () => {
    const later = door();
    const stand = standInVoice({ gates: { [SECOND]: later.opened } });
    const daemon = await startDaemon(stand);
    const client = await satellite(daemon);
    client.send({ type: "synthesize", data: { text: `${FIRST} ${SECOND} ${THIRD} ${FIRST}` } });
    await client.nextEvent();
    await client.close();
    later.open();
    // Another request gets its turn as soon as the clause that was being made is done.
    const next = await daemon.speak({ text: "Next." });
    expect(next.samples.length).toBe(12_000);
    expect(stand.said.map((clause) => clause.text)).not.toContain(THIRD);
  }, 60_000);

  it("a satellite is told when the rest could not be made, and is not told it was all", async () => {
    const stand = standInVoice({ samplesPerClause: 5_000_000, silent: true });
    const client = await satellite(await startDaemon(stand));
    client.send({ type: "synthesize", data: { text: "One. Two. Three." } });
    const types: string[] = [];
    let last: WyomingEvent;
    do {
      last = await client.nextEvent();
      types.push(last.type);
    } while (last.type !== "error" && last.type !== "audio-stop");
    expect(last.type).toBe("error");
    expect(types).not.toContain("audio-stop");
    expect(types).toContain("audio-chunk");
    // The connection is still good for the next question.
    expect((await client.describe()).type).toBe("info");
  }, 60_000);

  it("voice.say sends each clause when it is made and says at the end what it all was", async () => {
    const later = door();
    const stand = standInVoice({ samplesPerClause: 12_000, gates: { [SECOND]: later.opened } });
    const daemon = await startDaemon(stand);
    const { events, done } = say(daemon, `${FIRST} ${SECOND}`);
    await vi.waitFor(() => expect(Buffer.concat(events)).toEqual(standInPcm(12_000)), 20_000);
    later.open();
    expect(await done).toMatchObject({ sampleRate: 24_000, bytes: 48_000, durationMs: 1000 });
    expect(Buffer.concat(events)).toEqual(standInPcm(12_000, 2));
  }, 60_000);

  it("sound for a file is not cut inside its first clause, sound for a satellite may be", async () => {
    const long = "This is a rather long first sentence that goes on for quite some time before it ends.";
    const stand = standInVoice();
    const daemon = await startDaemon(stand);
    await say(daemon, long).done;
    await daemon.speak({ text: long });
    expect(stand.said.map((clause) => clause.text)).toEqual([long, long]);
    await (await satellite(daemon)).synthesize(long);
    expect(stand.said.length).toBeGreaterThan(3);
    expect(stand.said.slice(2).map((clause) => clause.text).join(" ")).toBe(long);
  }, 60_000);
});

describe("SpeechFrames", () => {
  /** A satellite that takes each event only when told to. */
  function slowWriter(): {
    write: (event: WyomingEvent) => Promise<boolean>;
    seen: WyomingEvent[];
    take: (ok?: boolean) => void;
  } {
    const seen: WyomingEvent[] = [];
    const held: Array<(ok: boolean) => void> = [];
    return {
      seen,
      write: (event) => {
        seen.push(event);
        return new Promise((resolve) => held.push(resolve));
      },
      take: (ok = true) => held.shift()?.(ok),
    };
  }

  it("takes sound without waiting for a slow satellite", async () => {
    const { write, seen, take } = slowWriter();
    const frames = new SpeechFrames(write, () => true);
    for (let i = 0; i < 10; i += 1) expect(frames.push(Buffer.alloc(20_000, i), FORMAT)).toBe(true);
    expect(seen.map((event) => event.type)).toEqual(["audio-start"]);
    const ended = frames.end();
    await vi.waitFor(() => {
      take();
      expect(seen.at(-1)?.type).toBe("audio-stop");
    });
    take();
    await ended;
    const sound = Buffer.concat(seen.map((event) => event.payload ?? Buffer.alloc(0)));
    expect(sound).toEqual(Buffer.concat(Array.from({ length: 10 }, (_, i) => Buffer.alloc(20_000, i))));
    expect(frames.push(Buffer.alloc(2), FORMAT)).toBe(false);
  });

  it("sends the end of a clause on its own when the next one does not come", async () => {
    const seen: WyomingEvent[] = [];
    const frames = new SpeechFrames(
      async (event) => {
        seen.push(event);
        return true;
      },
      () => true,
    );
    frames.push(Buffer.alloc(20_000, 1), FORMAT);
    await vi.waitFor(() =>
      expect(seen.map((event) => event.payload?.length)).toEqual([undefined, 16_384, 3_616]),
    );
    frames.push(Buffer.alloc(16_384, 2), FORMAT);
    await frames.end();
    expect(seen.map((event) => event.payload?.length)).toEqual([
      undefined, 16_384, 3_616, 16_384, undefined,
    ]); // prettier-ignore
  });

  it("takes nothing more once the satellite is gone, and lets the answer end", async () => {
    const { write, seen, take } = slowWriter();
    const frames = new SpeechFrames(write, () => true);
    frames.push(Buffer.alloc(40_000), FORMAT);
    take();
    await vi.waitFor(() => expect(seen.length).toBe(2));
    take(false);
    await vi.waitFor(() => expect(frames.push(Buffer.alloc(2), FORMAT)).toBe(false));
    await frames.end();
    expect(seen.map((event) => event.type)).toEqual(["audio-start", "audio-chunk"]);
  });

  it("breaks off without the rest and without an end it does not have", async () => {
    const { write, seen, take } = slowWriter();
    const frames = new SpeechFrames(write, () => true);
    frames.push(Buffer.alloc(400_000), FORMAT);
    const broken = frames.breakOff();
    take();
    await broken;
    expect(seen.map((event) => event.type)).toEqual(["audio-start"]);
  });
});

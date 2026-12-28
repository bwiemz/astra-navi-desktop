import { mkdtemp, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { Reach } from "../src/core/reach.ts";
import type { Sight } from "../src/core/sight.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { freePort } from "./helpers/sealedKeysRig.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";

/**
 * A watch or a phone that asks and waits is given her answer to that, over the real station: not
 * what she says meanwhile to another device, and not her late answer to the question before. One
 * that lost its connection while it waited may ask again, and she takes the question once.
 */

const PASSWORD = "tea at midnight";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

interface Said {
  status: number;
  json: Record<string, unknown>;
}

function post(
  port: number,
  path: string,
  body: unknown,
  pass: Record<string, string>,
  /** Breaks the connection. */
  line?: AbortSignal,
): Promise<Said> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        ...trustedOn(port),
        ...(line ? { signal: line } : {}),
        headers: { "Content-Type": "application/json", ...pass },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (part: string) => (text += part));
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> });
        });
      },
    );
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

/** Her brain as far as the station can tell: one answer at a time, begun before `take` returns. */
class OneAtATime {
  tell: (event: BrainEvent) => void = () => undefined;
  waiting: string[] = [];
  answering: string | null = null;
  /** Everything she was given, in order. */
  taken: string[] = [];
  full = false;

  take(text: string): boolean {
    if (this.full) return false;
    this.taken.push(text);
    this.waiting.push(text);
    if (this.answering === null) this.begin();
    return true;
  }

  begin(): void {
    this.answering = this.waiting.shift() ?? null;
    if (this.answering === null) this.tell({ type: "status", state: "idle" });
    else this.tell({ type: "status", state: "thinking", spoken: false, initiated: false, away: true });
  }

  start(): void {
    this.tell({ type: "reply-start" });
    this.tell({ type: "text", delta: `about ${this.answering}` });
  }

  /** The answer is over; `reminder` is what she then says of her own accord before the next one. */
  end(reminder?: string): void {
    this.tell({ type: "reply-end" });
    if (reminder !== undefined) {
      this.tell({ type: "status", state: "thinking", spoken: false, initiated: true });
      this.tell({ type: "reply-start" });
      this.tell({ type: "text", delta: reminder });
      this.tell({ type: "reply-end" });
    }
    this.begin();
  }
}

async function rig(): Promise<{
  brain: OneAtATime;
  ask(text: string, waitForReplyMs?: number, id?: unknown, line?: AbortSignal): Promise<Said>;
  /** The same way in, from the other device. */
  askThere(text: string, id: unknown): Promise<Said>;
  write(text: string, id?: unknown): Promise<Said>;
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-answers-"));
  const brain = new OneAtATime();
  const config = new ConfigStore(join(dir, "config.json"));
  const port = await freePort();
  await config.update({ devices: { ...config.value.devices, stationPort: port } });
  const reach = new Reach({
    config,
    sight: { readFrontWindow: () => Promise.resolve("") } as unknown as Sight,
    scriptDir: join(dir, "scratch"),
    modelsCacheDir: join(dir, "models"),
    handsScript: join(dir, "hands.py"),
    ownApps: [],
    stationDir: join(dir, "station"),
    stationOptions: { mdns: false, passwordCost: 1 << 14, localAddresses: () => ["127.0.0.1"] },
    onNotice: () => undefined,
    onAwayMessage: (text) => brain.take(text),
    onAwayStop: () => undefined,
    onProblem: () => undefined,
  });
  brain.tell = (event) => reach.onBrainEvent(event);
  await reach.setStation(true);
  await trustStation(reach.station);
  cleanups.push(async () => {
    await reach.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  const { station } = reach;
  if (!station) throw new Error("no station");
  await station.setAccount("captain", PASSWORD);
  const device = async (name: string): Promise<Record<string, string>> => {
    const paired = await post(port, "/pair", { code: station.beginPairing().code, name }, {});
    const pass = { Authorization: `Bearer ${String(paired.json["token"])}` };
    const signed = await post(port, "/sign-in", { username: "captain", password: PASSWORD }, pass);
    return { ...pass, "X-Session": String(signed.json["session"]) };
  };
  const [asks, writes] = [await device("Galaxy Watch7"), await device("Pixel 9")];
  return {
    brain,
    ask: (text, waitForReplyMs = 5_000, id, line) =>
      post(port, "/api/companion/ptt", { text, waitForReplyMs, id }, asks, line),
    askThere: (text, id) => post(port, "/api/companion/ptt", { text, id }, writes),
    write: (text, id) => post(port, "/say", { text, id }, writes),
  };
}

describe("her answer goes to whoever asked", () => {
  it("also when she needed a second try at it", async () => {
    const { brain, ask } = await rig();
    const answer = ask("how many eggs?");
    await vi.waitFor(() => expect(brain.answering).toBe("how many eggs?"));
    // The first try ended without a word, so she goes on with the same question.
    brain.tell({
      type: "status",
      state: "thinking",
      spoken: false,
      initiated: true,
      away: true,
      correction: true,
    });
    brain.start();
    brain.end();
    expect((await answer).json["reply"]).toBe("about how many eggs?");
  });

  it("not to a device that waits while she answers another one", async () => {
    const { brain, ask, write } = await rig();
    expect((await write("the phone's question")).status).toBe(202);
    const answer = ask("the watch's question");
    await vi.waitFor(() => expect(brain.waiting).toEqual(["the watch's question"]));
    brain.start();
    brain.end("The tea is ready.");
    brain.start();
    brain.end();
    expect(await answer).toMatchObject({
      status: 200,
      json: { status: "replied", reply: "about the watch's question" },
    });
  });

  it("and what she has said so far to somebody else is not passed off as the answer", async () => {
    const { brain, ask, write } = await rig();
    await write("the phone's question");
    brain.start();
    expect(await ask("the watch's question", 60)).toMatchObject({
      status: 202,
      json: { status: "accepted", reply: "" },
    });
  });

  it("nor is a late answer given to the next question", async () => {
    const { brain, ask } = await rig();
    expect((await ask("the first question", 60)).json["status"]).toBe("accepted");
    const second = ask("the second question");
    await vi.waitFor(() => expect(brain.waiting).toHaveLength(1));
    brain.start();
    brain.end();
    brain.start();
    brain.end();
    expect((await second).json["reply"]).toBe("about the second question");
  });

  it("also after questions that waited were dropped, when she was told to stop", async () => {
    const { brain, ask, write } = await rig();
    await write("one");
    await write("two");
    brain.waiting = [];
    brain.end();
    const answer = ask("three");
    await vi.waitFor(() => expect(brain.answering).toBe("three"));
    brain.start();
    brain.end();
    expect((await answer).json["reply"]).toBe("about three");
  });
});

describe("a question whose answer got lost on the way", () => {
  const ID = "0b9f3c1e-6f0a-4f7e-9b53-1d2c7e8a4b60";

  /** Asks, and loses the connection once she has the question. */
  async function askAndLose(r: Awaited<ReturnType<typeof rig>>, text: string, id: unknown): Promise<void> {
    const line = new AbortController();
    const lost = r.ask(text, 5_000, id, line.signal).catch((error: Error) => error.name);
    await vi.waitFor(() => expect(r.brain.taken).toEqual([text]));
    line.abort();
    expect(await lost).toBe("AbortError");
  }

  it("is taken once, and whoever asks again is given the answer to it", async () => {
    const r = await rig();
    await askAndLose(r, "add milk to my list", ID);
    const again = r.ask("add milk to my list", 5_000, ID);
    // The answer comes while it waits; asked again later still, it is the same one.
    r.brain.start();
    r.brain.end();
    const answer = { status: 200, json: { status: "replied", reply: "about add milk to my list" } };
    expect(await again).toMatchObject(answer);
    expect(await r.ask("add milk to my list", 5_000, ID)).toMatchObject(answer);
    expect(r.brain.taken).toEqual(["add milk to my list"]);
  });

  it("is taken once as well when it then comes as a written message, or the other way round", async () => {
    const r = await rig();
    await askAndLose(r, "add milk to my list", ID);
    // At once, though her answer to it is still to come: a page gives up on a PC that keeps it waiting.
    expect(await r.write("add milk to my list", ID)).toMatchObject({ status: 202, json: { ok: true } });
    const other = `${ID}-2`;
    expect((await r.write("and bread", other)).status).toBe(202);
    expect(await r.ask("and bread", 5_000, other)).toMatchObject({
      status: 202,
      json: { status: "accepted", reply: "" },
    });
    expect(r.brain.taken).toEqual(["add milk to my list", "and bread"]);
  });

  it("is not answered to another device that asks with the same id", async () => {
    const r = await rig();
    await askAndLose(r, "what is my doctor's number?", ID);
    r.brain.start();
    r.brain.end();
    const there = await r.askThere("what is my doctor's number?", ID);
    expect(there).toMatchObject({ status: 202, json: { status: "accepted", transcript: "", reply: "" } });
    expect(r.brain.taken).toHaveLength(1);
  });

  it("is taken the next time when she had no room for it", async () => {
    const r = await rig();
    r.brain.full = true;
    expect((await r.ask("add milk to my list", 0, ID)).status).toBe(429);
    r.brain.full = false;
    expect((await r.ask("add milk to my list", 0, ID)).status).toBe(202);
    expect(r.brain.taken).toEqual(["add milk to my list"]);
  });

  it("is another question when it has another id, or none that is one", async () => {
    const r = await rig();
    for (const id of [ID, `${ID}x`, undefined, undefined, "1", "1", 7, 7]) {
      expect((await r.ask("once more", 0, id)).status).toBe(202);
    }
    expect(r.brain.taken).toHaveLength(8);
  });
});

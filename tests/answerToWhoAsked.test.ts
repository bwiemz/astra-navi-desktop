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

/**
 * A watch or a phone that asks and waits is given her answer to that, over the real station: not
 * what she says meanwhile to another device, and not her late answer to the question before.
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

function post(port: number, path: string, body: unknown, pass: Record<string, string>): Promise<Said> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: "POST",
        rejectUnauthorized: false,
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

  take(text: string): boolean {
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
  ask(text: string, waitForReplyMs?: number): Promise<Said>;
  write(text: string): Promise<Said>;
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
    ask: (text, waitForReplyMs = 5_000) =>
      post(port, "/api/companion/ptt", { text, waitForReplyMs }, asks),
    write: (text) => post(port, "/say", { text }, writes),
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

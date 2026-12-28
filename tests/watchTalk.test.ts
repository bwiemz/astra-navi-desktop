import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HouseholdIsolationManager } from "../src/core/household.ts";
import { Station, type PairedDevice, type StationDeps } from "../src/core/station.ts";
import {
  TALK_ASK_MS,
  TALK_IDLE_MS,
  TALK_MOST_MS,
  TALK_WRONG_CODES,
} from "../src/core/station/talkPermissions.ts";
import { FRESH_AUTH_MAX_AGE_MS } from "../src/core/stationAccount.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";

/**
 * A watch does not sign in. It may be allowed to talk to her, on a signed-in phone, and must get
 * nothing else by that; and it must lose it whenever the owner takes trust back.
 */

const PASSWORD = "correct horse battery";
const GARBAGE = "x".repeat(43);

interface Reply {
  status: number;
  json: Record<string, unknown>;
}

interface Pass {
  token?: string;
  session?: string;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.().catch(() => undefined);
});

function call(
  port: number,
  route: string,
  pass: Pass = {},
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const [method = "GET", path = "/"] = route.split(" ");
  const payload =
    method !== "POST" ? null : Buffer.isBuffer(body) ? body : JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        ...trustedOn(port),
        headers: {
          ...(pass.token ? { Authorization: `Bearer ${pass.token}` } : {}),
          ...(pass.session ? { "X-Session": pass.session } : {}),
          ...(payload === null
            ? {}
            : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
          ...headers,
        },
      },
      (res) => {
        // An event stream that was let in never ends by itself.
        if (String(res.headers["content-type"]).startsWith("text/event-stream")) {
          resolve({ status: res.statusCode ?? 0, json: {} });
          req.destroy();
          return;
        }
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (part: string) => (text += part));
        res.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            // not every answer is JSON
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** What the page on `pass` is sent, as it comes. */
function listen(port: number, pass: Pass): Record<string, unknown>[] {
  const got: Record<string, unknown>[] = [];
  const req = httpsRequest(
    {
      host: "127.0.0.1",
      port,
      path: "/events",
      ...trustedOn(port),
      headers: { Authorization: `Bearer ${pass.token}`, "X-Session": pass.session ?? "" },
    },
    (res) => {
      let rest = "";
      res.setEncoding("utf8");
      res.on("data", (part: string) => {
        rest += part;
        const blocks = rest.split("\n\n");
        rest = blocks.pop() ?? "";
        for (const block of blocks) {
          if (block.startsWith("data: ")) got.push(JSON.parse(block.slice(6)));
        }
      });
    },
  );
  req.on("error", () => undefined);
  req.end();
  cleanups.push(async () => void req.destroy());
  return got;
}

interface Rig {
  station: Station;
  port: number;
  /** The station's clock, moved by hand. */
  clock: { now: number };
  phone: Required<Pass> & { id: string };
  watch: { token: string; id: string };
  heard: string[];
  commands: string[];
  allowed: string[];
  dir: string;
  restart(): Promise<void>;
  pair(name: string): Promise<{ token: string; id: string }>;
  signIn(token: string): Promise<string>;
}

async function rig(more: Partial<StationDeps> = {}, account = true): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "astra-watch-talk-"));
  const clock = { now: Date.now() };
  const heard: string[] = [];
  const commands: string[] = [];
  const allowed: string[] = [];
  const station = new Station({
    dir,
    port: 0,
    mdns: false,
    passwordCost: 1 << 14,
    localAddresses: () => ["127.0.0.1"],
    now: () => clock.now,
    onVoice: async () => "spoken words",
    onPtt: async ({ transcript }) => {
      heard.push(transcript);
      return { reply: `You said: ${transcript}`, mood: "happy" };
    },
    onFastVoiceCommand: async ({ transcript }) => {
      commands.push(transcript);
      return { matched: true, ok: true, reply: "Done as a command." };
    },
    onSay: () => true,
    onStop: () => undefined,
    onTalkAllowed: (watch: PairedDevice, by: PairedDevice) => {
      allowed.push(`${watch.name} by ${by.name}`);
    },
    ...more,
  });
  await station.start();
  await trustStation(station);
  cleanups.push(async () => {
    await station.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const made: Rig = {
    station,
    port: Number(new URL(station.addresses()[0] ?? "").port),
    clock,
    phone: { token: "", session: "", id: "" },
    watch: { token: "", id: "" },
    heard,
    commands,
    allowed,
    dir,
    async restart() {
      await station.stop();
      await station.start();
      await trustStation(station);
      made.port = Number(new URL(station.addresses()[0] ?? "").port);
    },
    async pair(name) {
      const paired = await call(made.port, "POST /pair", {}, { code: station.beginPairing().code, name });
      return {
        token: String(paired.json["token"]),
        id: String((paired.json["device"] as { id: string }).id),
      };
    },
    async signIn(token) {
      const signed = await call(made.port, "POST /sign-in", { token }, { username: "captain", password: PASSWORD });
      return String(signed.json["session"]);
    },
  };
  made.watch = await made.pair("Galaxy Watch7");
  const phone = await made.pair("Pixel 9");
  made.phone = { ...phone, session: "" };
  if (account) {
    await station.setAccount("captain", PASSWORD);
    made.phone.session = await made.signIn(phone.token);
  }
  return made;
}

const ask = (r: Rig, token = r.watch.token): Promise<Reply> =>
  call(r.port, "POST /api/watch/talk/ask", { token });
const allow = (r: Rig, code: unknown, pass: Pass = r.phone, device = r.watch.id): Promise<Reply> =>
  call(r.port, "POST /api/watch/talk/allow", pass, { device, code });
const collect = (r: Rig, secret: unknown, token = r.watch.token): Promise<Reply> =>
  call(r.port, "POST /api/watch/talk/collect", { token }, { ask: secret });
const say = (r: Rig, session: string, token = r.watch.token): Promise<Reply> =>
  call(r.port, "POST /api/companion/ptt", { token, session }, { text: "good morning" });

/** The whole way: the watch asks, the owner says yes, the watch collects. */
async function letIn(r: Rig): Promise<string> {
  const asked = await ask(r);
  expect((await allow(r, asked.json["code"])).status).toBe(200);
  const got = await collect(r, asked.json["ask"]);
  expect(got.json["state"]).toBe("allowed");
  return String(got.json["session"]);
}

/** A tenth of a second of silence. */
function wav(): Buffer {
  const made = Buffer.alloc(44 + 3200);
  made.write("RIFF", 0);
  made.writeUInt32LE(36 + 3200, 4);
  made.write("WAVEfmt ", 8);
  made.writeUInt32LE(16, 16);
  made.writeUInt16LE(1, 20);
  made.writeUInt16LE(1, 22);
  made.writeUInt32LE(16_000, 24);
  made.writeUInt32LE(32_000, 28);
  made.writeUInt16LE(2, 32);
  made.writeUInt16LE(16, 34);
  made.write("data", 36);
  made.writeUInt32LE(3200, 40);
  return made;
}

describe("a watch that is allowed to talk to her", () => {
  it("asks, is allowed with the code from its own display, and then talks", async () => {
    const r = await rig();
    expect((await say(r, GARBAGE)).json).toMatchObject({ need: "sign-in" });
    const page = listen(r.port, r.phone);

    const asked = await ask(r);
    expect(asked.status).toBe(200);
    expect(asked.json).toMatchObject({
      code: expect.stringMatching(/^\d{4}$/),
      ask: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      seconds: TALK_ASK_MS / 1000,
    });
    const secret = String(asked.json["ask"]);
    const code = String(asked.json["code"]);
    expect((await collect(r, secret)).json).toEqual({ state: "waiting" });

    const wrong = code === "0000" ? "0001" : "0000";
    expect(await allow(r, wrong)).toMatchObject({ status: 403, json: { need: "code" } });
    expect((await collect(r, secret)).json).toEqual({ state: "waiting" });
    expect(await allow(r, code)).toMatchObject({ status: 200, json: { name: "Galaxy Watch7" } });
    expect(r.allowed).toEqual(["Galaxy Watch7 by Pixel 9"]);

    const got = await collect(r, secret);
    const session = String(got.json["session"]);
    expect(got.json).toEqual({ state: "allowed", session: expect.stringMatching(/^[\w-]{43}$/) });
    // Once: whoever has the question's secret later gets nothing for it.
    expect((await collect(r, secret)).json).toEqual({ state: "over" });

    expect(await say(r, session)).toMatchObject({
      status: 200,
      json: { status: "replied", reply: "You said: good morning" },
    });
    expect(r.heard).toEqual(["good morning"]);
    expect(r.commands).toEqual([]);
    expect(r.station.talkAllowed()).toEqual([
      { deviceId: r.watch.id, since: r.clock.now, by: r.phone.id },
    ]);

    // The phone is told which watch, and neither the code nor anything that opens the way.
    await vi.waitFor(() =>
      expect(page.filter((m) => m["type"] === "watch-talk").at(-1)).toEqual({
        type: "watch-talk",
        waiting: [],
        allowed: [{ id: r.watch.id, name: "Galaxy Watch7", since: r.clock.now }],
      }),
    );
    expect(page).toContainEqual({
      type: "watch-talk",
      waiting: [{ id: r.watch.id, name: "Galaxy Watch7", seconds: TALK_ASK_MS / 1000 }],
      allowed: [],
    });
    const told = JSON.stringify(page.filter((m) => m["type"] === "watch-talk"));
    for (const hidden of [secret, session, `"${code}"`]) expect(told).not.toContain(hidden);
    // A page opened afterwards knows as well.
    const later = listen(r.port, r.phone);
    await vi.waitFor(() => expect(later.some((m) => m["type"] === "watch-talk")).toBe(true));
  });

  it("opens nothing but talking: every other route answers as it does to no sign-in at all", async () => {
    const r = await rig({
      approvals: {
        cards: () => [
          {
            id: "approval_card_abcdef01",
            mission: "Deploy",
            missionId: "m-1",
            step: 1,
            steps: 1,
            title: "Restart",
            where: "this PC",
            command: "true",
            reason: "",
            askedAt: new Date(0).toISOString(),
          },
        ],
        answer: () => {
          throw new Error("A watch must never answer a question.");
        },
      },
    });
    const session = await letIn(r);
    const source =
      (await readFile("src/core/station.ts", "utf8")) +
      (await readFile("src/core/station/types.ts", "utf8"));
    const routes = [...new Set(source.match(/(?<=")(?:GET|POST) \/[\w/.-]*(?=")/g))].filter(
      // Signing out ends the permission; that has a test of its own.
      (route) => route !== "POST /sign-out",
    );
    expect(routes.length).toBeGreaterThan(50);
    const talking = new Set(["POST /api/companion/ptt"]);
    const other: string[] = [];
    for (const route of routes) {
      if (talking.has(route)) continue;
      const body = { id: "approval_card_abcdef01", allow: true, device: r.watch.id, code: "0000" };
      // Two devices with nothing, so that neither uses up the other's allowance.
      const without = await call(r.port, route, { token: r.watch.token, session: GARBAGE }, body);
      const withIt = await call(r.port, route, { token: r.watch.token, session }, body);
      if (without.status !== withIt.status) other.push(`${route}: ${without.status} ${withIt.status}`);
    }
    expect(other).toEqual([]);
    for (const route of ["GET /events", "POST /say", "POST /approve", "POST /api/command", "POST /api/voice/ticket"]) {
      expect(await call(r.port, route, { token: r.watch.token, session })).toMatchObject({
        status: 401,
        json: { need: "sign-in" },
      });
    }
    const state = await call(r.port, "GET /api/companion/state", { token: r.watch.token, session });
    expect(state.json).toMatchObject({
      mayTalk: true,
      authenticatedSession: false,
      pendingApprovalsCount: 1,
      pendingApprovals: [],
    });
    expect(
      (await call(r.port, "GET /api/companion/state", { token: r.watch.token })).json["mayTalk"],
    ).toBe(false);
  });

  it("takes spoken words, and never as one of the quick commands a signed-in phone has", async () => {
    const r = await rig();
    const session = await letIn(r);
    const spoken = await call(
      r.port,
      "POST /api/companion/ptt",
      { token: r.watch.token, session },
      { audioBase64: wav().toString("base64"), mimeType: "audio/wav" },
    );
    expect(spoken).toMatchObject({ status: 200, json: { reply: "You said: spoken words" } });
    expect(r.commands).toEqual([]);
    expect((await say(r, r.phone.session, r.phone.token)).json["reply"]).toBe("Done as a command.");
    expect(r.commands).toEqual(["good morning"]);
  });

  it("is heard through the phone as well, for as long as the watch itself may talk", async () => {
    const r = await rig();
    const session = await letIn(r);
    const passOn = (talkFor: unknown, by: Pass = r.phone): Promise<Reply> =>
      call(r.port, "POST /api/companion/ptt", by, { text: "good morning", talkFor });
    const refused = { status: 403, json: { need: "ask" } };
    const mark = createHash("sha256").update(session).digest("hex");

    expect(await passOn(mark)).toMatchObject({ status: 200, json: { reply: "You said: good morning" } });
    // Talk and never a command, though the phone that passes it on is signed in.
    expect(r.commands).toEqual([]);
    // Neither a hash of something else, nor the key itself, nor an empty one will do.
    for (const wrong of ["0".repeat(64), session, "", null, 7]) expect(await passOn(wrong)).toMatchObject(refused);
    // And the hash alone opens nothing: not without the phone's sign-in, and not in place of one.
    expect((await passOn(mark, { token: r.phone.token })).status).toBe(401);
    expect((await say(r, mark)).status).toBe(401);

    r.heard.length = 0;
    expect(r.station.endTalk(r.watch.id)).toBe(true);
    expect(await passOn(mark)).toMatchObject(refused);
    expect(r.heard).toEqual([]);
  });

  it("is heard once when its words come over the phone too, because the PC's answer got lost", async () => {
    const r = await rig();
    const session = await letIn(r);
    const said = { text: "add milk to my list", id: "0b9f3c1e-6f0a-4f7e-9b53-1d2c7e8a4b60" };
    const talkFor = createHash("sha256").update(session).digest("hex");
    const direct = (): Promise<Reply> =>
      call(r.port, "POST /api/companion/ptt", { token: r.watch.token, session }, said);
    const passOn = (): Promise<Reply> =>
      call(r.port, "POST /api/companion/ptt", r.phone, { ...said, talkFor, waitForReplyMs: 0 });

    expect((await direct()).status).toBe(200);
    // The phone learns that she has it, and nothing of what she said to the watch.
    expect(await passOn()).toMatchObject({ status: 202, json: { status: "accepted", reply: "" } });
    expect(await direct()).toMatchObject({ json: { reply: "You said: add milk to my list" } });
    expect(r.heard).toEqual(["add milk to my list"]);

    // An id she knows is no way in: the watch has to be allowed each time.
    r.station.endTalk(r.watch.id);
    expect((await passOn()).status).toBe(403);
    expect((await direct()).status).toBe(401);
  });

  it("is heard once when it sends a recording again while the first is still being written down", async () => {
    const written: (() => void)[] = [];
    const r = await rig({
      onVoice: () => new Promise((resolve) => written.push(() => resolve("add milk to my list"))),
    });
    const session = await letIn(r);
    const send = (): Promise<Reply> =>
      call(
        r.port,
        "POST /api/companion/ptt",
        { token: r.watch.token, session },
        { audioBase64: wav().toString("base64"), mimeType: "audio/wav", id: "recording-0001" },
      );
    const first = send();
    await vi.waitFor(() => expect(written).toHaveLength(1));
    const again = send();
    // Long enough for the second to have got as far as the first.
    await call(r.port, "GET /api/companion/state", { token: r.watch.token });
    written.forEach((done) => done());
    for (const answer of [await first, await again]) {
      expect(answer).toMatchObject({ status: 200, json: { transcript: "add milk to my list" } });
    }
    expect(written).toHaveLength(1);
    expect(r.heard).toEqual(["add milk to my list"]);
  });

  it("is answered in the time it asked for, although making out the words is part of that", async () => {
    const heard: string[] = [];
    const r = await rig({
      onVoice: () => new Promise((resolve) => setTimeout(() => resolve("water the plants"), 700)),
      onPtt: undefined,
      onSay: (text) => {
        heard.push(text);
        setTimeout(() => {
          r.station.broadcast({ type: "reply-start" }, text);
          r.station.broadcast({ type: "text", delta: "Done." });
          r.station.broadcast({ type: "reply-end" });
        }, 100);
        return true;
      },
    });
    const session = await letIn(r);
    const speak = (waitForReplyMs: number): Promise<Reply> =>
      call(
        r.port,
        "POST /api/companion/ptt",
        { token: r.watch.token, session },
        { audioBase64: wav().toString("base64"), mimeType: "audio/wav", waitForReplyMs },
      );
    // The time was over with the words made out: she has them, and nobody waits for the answer.
    expect(await speak(600)).toMatchObject({
      status: 202,
      json: { status: "accepted", transcript: "water the plants", reply: "" },
    });
    // With time left the answer still comes back.
    expect(await speak(20_000)).toMatchObject({ status: 200, json: { reply: "Done." } });
    expect(heard).toEqual(["water the plants", "water the plants"]);
  });

  it("is told what is missing when the PC has no model yet that turns speech into words", async () => {
    let error = Object.assign(new Error("Not here."), { name: "HelperModelNotDownloadedError" });
    const r = await rig({ onVoice: () => Promise.reject(error) });
    const session = await letIn(r);
    const recording = wav();
    const inJson = { audioBase64: recording.toString("base64"), mimeType: "audio/wav" };
    const pass = { token: r.watch.token, session };
    const refusal = {
      status: 503,
      json: { need: "speech-model", error: expect.stringContaining('Settings under "Helper models"') },
    };
    expect(await call(r.port, "POST /api/companion/ptt", pass, inJson)).toMatchObject(refusal);
    // The page's own way for a recording says the same.
    expect(
      await call(r.port, "POST /voice", r.phone, recording, { "Content-Type": "audio/wav" }),
    ).toMatchObject(refusal);
    expect(r.heard).toEqual([]);
    // Anything else that fails there is not passed off as that.
    error = new Error("broken");
    const other = await call(r.port, "POST /api/companion/ptt", pass, inJson);
    expect(other).toMatchObject({ status: 500 });
    expect(other.json).not.toHaveProperty("need");
  });

  it("is not heard any more when that ends while its words are being written down", async () => {
    const written: (() => void)[] = [];
    const r = await rig({
      onVoice: () => new Promise((resolve) => written.push(() => resolve("too late"))),
    });
    const session = await letIn(r);
    const said = call(
      r.port,
      "POST /api/companion/ptt",
      { token: r.watch.token, session },
      { audioBase64: wav().toString("base64"), mimeType: "audio/wav" },
    );
    await vi.waitFor(() => expect(written).toHaveLength(1));
    r.station.endTalk(r.watch.id);
    written[0]?.();
    expect(await said).toMatchObject({ status: 401, json: { need: "sign-in" } });
    expect(r.heard).toEqual([]);
  });
});

describe("who may allow a watch to talk", () => {
  it("only a signed-in phone of the owner, freshly checked, and never the watch itself", async () => {
    const r = await rig();
    const asked = await ask(r);
    const code = asked.json["code"];
    expect((await call(r.port, "POST /api/watch/talk/allow", {}, {})).status).toBe(401);
    for (const session of [undefined, GARBAGE]) {
      expect(await allow(r, code, { token: r.phone.token, ...(session ? { session } : {}) })).toMatchObject({
        status: 401,
        json: { need: "sign-in" },
      });
    }
    // The phone's session is no use from the watch.
    expect((await allow(r, code, { token: r.watch.token, session: r.phone.session })).status).toBe(401);
    expect((await allow(r, code, r.phone, r.phone.id)).status).toBe(400);
    expect(await allow(r, code, r.phone, "someone-else")).toMatchObject({ status: 404 });

    r.clock.now += FRESH_AUTH_MAX_AGE_MS + 1;
    const again = await ask(r);
    expect(await allow(r, again.json["code"])).toMatchObject({
      status: 401,
      json: { need: "fresh-biometric" },
    });
    r.phone.session = await r.signIn(r.phone.token);
    expect((await allow(r, again.json["code"])).status).toBe(200);
  });

  it("not somebody else of the household", async () => {
    const household = new HouseholdIsolationManager({ enabled: true });
    const r = await rig({ household });
    await r.station.setDeviceIdentity(r.phone.id, { role: "owner", userId: "owner" });
    const guest = await r.pair("Guest phone");
    await r.station.setDeviceIdentity(guest.id, { role: "member", userId: "guest" });
    const session = await r.signIn(guest.token);
    const page = listen(r.port, { token: guest.token, session });
    const asked = await ask(r);
    expect((await allow(r, asked.json["code"], { token: guest.token, session })).status).toBe(403);
    expect(
      (await call(r.port, "POST /api/watch/talk/end", { token: guest.token, session }, { device: r.watch.id })).status,
    ).toBe(403);
    expect((await collect(r, asked.json["ask"])).json).toEqual({ state: "waiting" });
    await vi.waitFor(() => expect(page.some((m) => m["type"] === "hello")).toBe(true));
    expect(page.some((m) => m["type"] === "watch-talk")).toBe(false);
  });

  it("has a few tries at the code, and none after the question is over", async () => {
    const r = await rig();
    const asked = await ask(r);
    const wrong = asked.json["code"] === "0000" ? "0001" : "0000";
    for (let i = 1; i < TALK_WRONG_CODES; i += 1) expect((await allow(r, wrong)).status).toBe(403);
    expect(await allow(r, wrong)).toMatchObject({ status: 404, json: { need: "ask" } });
    expect((await allow(r, asked.json["code"])).status).toBe(404);
    expect((await collect(r, asked.json["ask"])).json).toEqual({ state: "over" });

    const late = await ask(r);
    r.clock.now += TALK_ASK_MS;
    r.phone.session = await r.signIn(r.phone.token);
    expect((await allow(r, late.json["code"])).status).toBe(404);
    expect((await collect(r, late.json["ask"])).json).toEqual({ state: "over" });
  });

  it("is asked for the code of the last question only", async () => {
    const r = await rig();
    const first = await ask(r);
    const second = await ask(r);
    expect((await collect(r, first.json["ask"])).json).toEqual({ state: "over" });
    expect((await allow(r, second.json["code"])).status).toBe(200);
    // The yes is for the watch it was given for: another paired device cannot collect it.
    const thief = await r.pair("Old phone");
    expect((await collect(r, second.json["ask"], thief.token)).json).toEqual({ state: "over" });
    expect((await collect(r, "not the secret")).json).toEqual({ state: "over" });
    expect((await collect(r, second.json["ask"])).json).toMatchObject({ state: "allowed" });
  });

  it("not for a question the watch has taken back", async () => {
    const r = await rig();
    const asked = await ask(r);
    const stop = (secret: unknown): Promise<Reply> =>
      call(r.port, "POST /api/watch/talk/collect", r.watch, { ask: secret, stop: true });
    expect((await stop("not the secret")).json).toEqual({ state: "over" });
    expect((await collect(r, asked.json["ask"])).json).toEqual({ state: "waiting" });
    expect((await stop(asked.json["ask"])).json).toEqual({ state: "over" });
    expect((await allow(r, asked.json["code"])).status).toBe(404);
  });

  it("nobody before there is a name and password, and nobody who is not paired", async () => {
    const r = await rig({}, false);
    expect(await ask(r)).toMatchObject({ status: 403, json: { need: "account" } });
    for (const route of ["ask", "collect", "allow", "end"]) {
      expect((await call(r.port, `POST /api/watch/talk/${route}`)).status).toBe(401);
      expect(
        (await call(r.port, `POST /api/watch/talk/${route}`, r.watch, {}, { Host: "evil.example" })).status,
      ).toBe(421);
    }
  });

  it("not without limit, and not with a body of any size", async () => {
    const r = await rig();
    const big = { ask: "x".repeat(9000) };
    expect((await call(r.port, "POST /api/watch/talk/collect", r.watch, big)).status).toBe(413);
    const asks = [];
    for (let i = 0; i < 7; i += 1) asks.push((await ask(r)).status);
    expect(asks).toEqual([200, 200, 200, 200, 200, 200, 429]);
    const collects = [];
    for (let i = 0; i < 60; i += 1) collects.push((await collect(r, GARBAGE)).status);
    expect(collects.filter((status) => status === 429)).toHaveLength(1);
    const yeses = [];
    for (let i = 0; i < 11; i += 1) yeses.push((await allow(r, "none")).status);
    expect(yeses.at(-1)).toBe(429);
    expect(yeses.slice(0, 10)).not.toContain(429);
  });
});

describe("what ends a watch's permission to talk", () => {
  const talks = async (r: Rig, session: string): Promise<boolean> =>
    (await say(r, session)).status === 200;

  it("time: unused for half a day, or a week however much it is used", async () => {
    const r = await rig();
    const session = await letIn(r);
    r.clock.now += TALK_IDLE_MS;
    expect(await talks(r, session)).toBe(true);
    // Looking is not talking.
    r.clock.now += TALK_IDLE_MS / 2;
    await call(r.port, "GET /api/companion/state", { token: r.watch.token, session });
    r.clock.now += TALK_IDLE_MS / 2 + 1;
    expect(await talks(r, session)).toBe(false);
    expect(r.station.talkAllowed()).toEqual([]);

    r.phone.session = await r.signIn(r.phone.token);
    const second = await letIn(r);
    const since = r.clock.now;
    while (r.clock.now + TALK_IDLE_MS <= since + TALK_MOST_MS) {
      r.clock.now += TALK_IDLE_MS;
      expect(await talks(r, second)).toBe(true);
    }
    r.clock.now = since + TALK_MOST_MS + 1;
    expect(await talks(r, second)).toBe(false);
  });

  const ends: Record<string, (r: Rig, session: string) => Promise<unknown>> = {
    "a restart of her": (r) => r.restart(),
    "another password": (r) => r.station.setAccount("captain", "another long password"),
    "removing the watch": (r) => r.station.forget(r.watch.id),
    "revoking the watch everywhere": (r) => r.station.revokeDeviceEverywhere(r.watch.id),
    "removing the phone it was allowed on": (r) => r.station.forget(r.phone.id),
    "revoking that phone everywhere": (r) => r.station.revokeDeviceEverywhere(r.phone.id),
    "the owner at the PC": async (r) => expect(r.station.endTalk(r.watch.id)).toBe(true),
    "the owner on the phone": async (r) =>
      expect(
        (await call(r.port, "POST /api/watch/talk/end", r.phone, { device: r.watch.id })).json,
      ).toEqual({ ok: true, ended: true }),
    "the watch itself": (r, session) =>
      call(r.port, "POST /sign-out", { token: r.watch.token, session }),
  };
  for (const [what, end] of Object.entries(ends)) {
    it(what, async () => {
      const r = await rig();
      const session = await letIn(r);
      expect(await talks(r, session)).toBe(true);
      await end(r, session);
      expect(await talks(r, session)).toBe(false);
      expect(r.station.talkAllowed()).toEqual([]);
    });
  }

  it("the same before the watch has collected it", async () => {
    const r = await rig();
    for (const end of [
      () => r.station.endTalk(r.watch.id),
      () => r.station.setAccount("captain", PASSWORD),
      () => r.station.forget(r.phone.id),
    ]) {
      const asked = await ask(r);
      expect((await allow(r, asked.json["code"])).status).toBe(200);
      expect(r.station.talkAllowed()).toHaveLength(1);
      await end();
      expect(r.station.talkAllowed()).toEqual([]);
      expect((await collect(r, asked.json["ask"])).json).toEqual({ state: "over" });
      r.phone.session = await r.signIn(r.phone.token);
    }
  });

  it("not the phone signing out by itself, which its app does every time it is left", async () => {
    const r = await rig();
    const session = await letIn(r);
    await call(r.port, "POST /sign-out", r.phone);
    expect(await talks(r, session)).toBe(true);
    // And another phone that is removed has nothing to do with it.
    const other = await r.pair("Tablet");
    await r.station.forget(other.id);
    expect(await talks(r, session)).toBe(true);
  });

  it("leaves nothing of it on the disk", async () => {
    const r = await rig();
    const session = await letIn(r);
    await r.station.stop();
    const { readdir } = await import("node:fs/promises");
    const kept = await Promise.all(
      (await readdir(r.dir)).map((name) => readFile(join(r.dir, name), "utf8")),
    );
    expect(kept.join("\n")).not.toContain(session);
    // Without the PC's key and certificate: random letters, which spell "talk" once in a while.
    const inWords = kept.join("\n").replace(/-----BEGIN ([A-Z ]+)-----[^-]*-----END \1-----/g, "");
    expect(inWords).toContain("captain");
    expect(inWords).not.toContain("-----");
    expect(inWords).not.toMatch(/talk/i);
  });
});

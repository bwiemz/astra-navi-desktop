import { readFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLOUD_PROFILE_CARD_SEALED_FILE,
  CloudProfileCardStore,
} from "../src/core/cloudProfileCard.ts";
import { Learner } from "../src/core/learner.ts";
import { sealedNameFor } from "../src/core/sealedFile.ts";
import { Station, STATION_DEVICES_FILE, type PairedDevice } from "../src/core/station.ts";
import { STATION_ACCOUNT_FILE, StationAccount } from "../src/core/stationAccount.ts";
import { asideCopies, expectKeptAsideOnce, sealedRig } from "./helpers/sealedAside.ts";

type Rig = Awaited<ReturnType<typeof sealedRig>>;

const NOW = new Date("2026-12-10T12:00:00.000Z");
/** The least cost the account takes, so that these tests do not take a third of a second a try. */
const CHEAP = 1 << 14;
const PASSWORD = "correct horse battery";

let rig: Rig;
beforeEach(async () => {
  rig = await sealedRig();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rig.cleanup();
});

function liveText(name: string): string {
  return rig.enc.readEncryptedSync(name).toString("utf8");
}

describe("cloudProfileCard sealed file that won't parse", () => {
  const make = (): CloudProfileCardStore =>
    new CloudProfileCardStore(join(rig.dir, "cloud-profile-card.json"), {
      encryptedStore: rig.enc,
      now: () => NOW,
    });
  const source = { source: "manual_owner_input" } as const;
  const doc = (version: number): string =>
    JSON.stringify({
      version,
      enabled: true,
      fields: {
        displayName: "Captain",
        tonePreferences: "",
        displayPreferences: "",
        staticBio: "",
      },
      origin: "manual_owner_input",
      updatedAt: NOW.toISOString(),
    });

  async function exercise(text: string): Promise<void> {
    await rig.enc.writeEncrypted(CLOUD_PROFILE_CARD_SEALED_FILE, text);
    const original = readFileSync(join(rig.dir, CLOUD_PROFILE_CARD_SEALED_FILE));
    const store = make();
    const state = await store.load();
    expect(state.enabled).toBe(false);
    expect(state.fields.displayName).toBe("");
    await store.setCard({ displayName: "First" }, source);
    expectKeptAsideOnce(rig.dir, CLOUD_PROFILE_CARD_SEALED_FILE, original);
    expect(JSON.parse(liveText(CLOUD_PROFILE_CARD_SEALED_FILE)).fields.displayName).toBe("First");
    await store.load();
    await store.setCard({ displayName: "Second" }, source);
    expectKeptAsideOnce(rig.dir, CLOUD_PROFILE_CARD_SEALED_FILE, original);
  }

  it("cloudProfileCard: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("cloudProfileCard: a newer version is kept aside, not read as hers", async () => {
    await exercise(doc(2));
  });
  it("cloudProfileCard: a file that parses is never set aside", async () => {
    await rig.enc.writeEncrypted(CLOUD_PROFILE_CARD_SEALED_FILE, doc(1));
    const store = make();
    expect((await store.load()).fields.displayName).toBe("Captain");
    await store.setCard({ displayName: "Second" }, source);
    expect(asideCopies(rig.dir, CLOUD_PROFILE_CARD_SEALED_FILE)).toEqual([]);
    expect(JSON.parse(liveText(CLOUD_PROFILE_CARD_SEALED_FILE)).fields.displayName).toBe("Second");
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("learner sealed journal that won't parse", () => {
  const JOURNAL = sealedNameFor("journal.json");
  const make = (): Learner =>
    new Learner({
      // The journal is all these tests touch: nothing here writes anything up.
      memory: {} as never,
      recall: {} as never,
      ask: () => Promise.resolve(null),
      journalFile: join(rig.dir, "journal.json"),
      encryptedStore: rig.enc,
      quietMs: 60_000,
    });
  const turn = (said: string): Parameters<Learner["record"]>[0] => ({
    at: NOW.toISOString(),
    said,
    reply: "A reply.",
    did: [],
  });
  const doc = (version: number): string =>
    JSON.stringify({ version, turns: [turn("An older exchange")] });
  const saidInLive = (): string[] =>
    (JSON.parse(liveText(JOURNAL)) as { turns: { said: string }[] }).turns.map((t) => t.said);

  async function exercise(text: string): Promise<void> {
    await rig.enc.writeEncrypted(JOURNAL, text);
    const original = readFileSync(join(rig.dir, JOURNAL));
    const learner = make();
    await learner.load();
    expect(learner.waiting).toBe(0);
    learner.record(turn("First"));
    await learner.flush();
    expectKeptAsideOnce(rig.dir, JOURNAL, original);
    expect(saidInLive()).toEqual(["First"]);
    learner.record(turn("Second"));
    await learner.flush();
    expectKeptAsideOnce(rig.dir, JOURNAL, original);
    await learner.dispose();
  }

  it("learner: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("learner: a newer version is kept aside, not read as hers", async () => {
    await exercise(doc(2));
  });
  it("learner: a file that parses is never set aside", async () => {
    await rig.enc.writeEncrypted(JOURNAL, doc(1));
    const learner = make();
    await learner.load();
    expect(learner.waiting).toBe(1);
    learner.record(turn("Second"));
    await learner.flush();
    expect(asideCopies(rig.dir, JOURNAL)).toEqual([]);
    expect(saidInLive()).toEqual(["An older exchange", "Second"]);
    expect(console.warn).not.toHaveBeenCalled();
    await learner.dispose();
  });
});

describe("stationAccount sealed file that won't parse", () => {
  const make = (): StationAccount =>
    new StationAccount({
      dir: rig.dir,
      encryptedStore: rig.enc,
      now: () => NOW.getTime(),
      cost: CHEAP,
    });
  const validDoc = (version: number): string =>
    JSON.stringify({
      version,
      username: "captain",
      salt: "a".repeat(32),
      hash: "b".repeat(64),
      changedAt: NOW.toISOString(),
      cost: CHEAP,
      unlock: {},
    });

  async function exercise(text: string): Promise<void> {
    await rig.enc.writeEncrypted(STATION_ACCOUNT_FILE, text);
    const original = readFileSync(join(rig.dir, STATION_ACCOUNT_FILE));
    const account = make();
    await account.load();
    expect(account.exists).toBe(false);
    // Starting empty admits nobody: no sign-in, no session.
    expect(await account.signIn("phone", "captain", PASSWORD)).toBeNull();
    expect(account.check("phone", "x".repeat(43))).toBe(false);
    await account.set("captain", PASSWORD);
    expectKeptAsideOnce(rig.dir, STATION_ACCOUNT_FILE, original);
    expect((JSON.parse(liveText(STATION_ACCOUNT_FILE)) as { username: string }).username).toBe(
      "captain",
    );
    await account.set("captain2", PASSWORD);
    expectKeptAsideOnce(rig.dir, STATION_ACCOUNT_FILE, original);
  }

  it("stationAccount: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    await exercise("{not json");
  });
  it("stationAccount: a newer version is kept aside, not read as hers", async () => {
    await exercise(validDoc(2));
  });
  it("stationAccount: a file that parses is never set aside", async () => {
    const first = make();
    await first.load();
    await first.set("captain", PASSWORD);
    expect(asideCopies(rig.dir, STATION_ACCOUNT_FILE)).toEqual([]);
    const again = make();
    await again.load();
    expect(again.exists).toBe(true);
    await again.set("captain2", PASSWORD);
    expect(asideCopies(rig.dir, STATION_ACCOUNT_FILE)).toEqual([]);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

describe("station devices sealed file that won't parse", () => {
  const open: Station[] = [];
  afterEach(async () => {
    await Promise.all(open.splice(0).map((station) => station.stop()));
  });

  async function start(): Promise<{ station: Station; port: number }> {
    const station = new Station({
      dir: rig.dir,
      port: 0,
      onSay: () => true,
      onStop: () => undefined,
      mdns: false,
      localAddresses: () => ["127.0.0.1"],
      passwordCost: CHEAP,
      encryptedStore: rig.enc,
    });
    await station.start();
    open.push(station);
    return { station, port: Number(new URL(station.addresses()[0] ?? "").port) };
  }

  function post(
    port: number,
    path: string,
    body: unknown,
    token?: string,
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    return new Promise((resolve, reject) => {
      const outgoing = request(
        {
          host: "127.0.0.1",
          port,
          method: "POST",
          path,
          rejectUnauthorized: false,
          agent: false,
          headers: {
            "Content-Type": "application/json",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            let json: Record<string, unknown> = {};
            try {
              json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
            } catch {
              // not every answer is JSON
            }
            resolve({ status: response.statusCode ?? 0, json });
          });
        },
      );
      outgoing.on("error", reject);
      outgoing.end(JSON.stringify(body));
    });
  }

  /** Pairs one more phone; resolves to the token it was given. */
  async function pair(running: { station: Station; port: number }, name: string): Promise<string> {
    const { code } = running.station.beginPairing();
    const answer = await post(running.port, "/pair", { code, name });
    expect(answer.status).toBe(200);
    return String(answer.json["token"]);
  }

  it("station devices: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    // A phone that was paired, and its token, before the list went bad.
    const before = await start();
    const oldToken = await pair(before, "Old phone");
    await before.station.stop();
    open.length = 0;
    await rig.enc.writeEncrypted(STATION_DEVICES_FILE, "{not json");
    const original = readFileSync(join(rig.dir, STATION_DEVICES_FILE));

    const running = await start();
    expect(running.station.devices()).toEqual([]);
    // Starting empty admits nobody: the old token opens nothing.
    expect((await post(running.port, "/say", { text: "hi" }, oldToken)).status).toBe(401);

    await pair(running, "New phone");
    expectKeptAsideOnce(rig.dir, STATION_DEVICES_FILE, original);
    const names = (): string[] =>
      (JSON.parse(liveText(STATION_DEVICES_FILE)) as { devices: PairedDevice[] }).devices.map(
        (device) => device.name,
      );
    expect(names()).toEqual(["New phone"]);
    await pair(running, "Another phone");
    expectKeptAsideOnce(rig.dir, STATION_DEVICES_FILE, original);
    expect(names()).toEqual(["New phone", "Another phone"]);
  });
  it("station devices: a list of the wrong shape is kept aside, and she starts empty", async () => {
    await rig.enc.writeEncrypted(STATION_DEVICES_FILE, JSON.stringify({ devices: "none" }));
    const original = readFileSync(join(rig.dir, STATION_DEVICES_FILE));
    const running = await start();
    expect(running.station.devices()).toEqual([]);
    await pair(running, "New phone");
    expectKeptAsideOnce(rig.dir, STATION_DEVICES_FILE, original);
  });
  it("station devices: a file that parses is never set aside", async () => {
    const first = await start();
    await pair(first, "Phone");
    await first.station.stop();
    open.length = 0;
    const second = await start();
    expect(second.station.devices().map((device) => device.name)).toEqual(["Phone"]);
    await pair(second, "Another phone");
    expect(asideCopies(rig.dir, STATION_DEVICES_FILE)).toEqual([]);
    expect(second.station.devices()).toHaveLength(2);
    expect(console.warn).not.toHaveBeenCalled();
  });
});

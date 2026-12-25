import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { generatePeerKeypair, PeerStateSyncEngine } from "../src/core/peerSync.ts";
import { HerStore } from "../src/core/store.ts";
import { MemorySyncBridge } from "../src/core/sync/memorySyncBridge.ts";
import { missionsPassedOn, talkPassedOn } from "../src/core/sync/wordsPassedOn.ts";
import { EVERYTHING, type Erased } from "../src/core/wordsKept.ts";

const SHARED = new Uint8Array(32).fill(0x3c);
const KEYS = { here: generatePeerKeypair("pc-here"), other: generatePeerKeypair("pc-other") };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** This computer: `start` begins the sync anew, as after a restart. */
async function here() {
  const dataDir = await mkdtemp(join(tmpdir(), "astra-passed-on-"));
  const encryptedStore = new EncryptedStore({ dataDir, key: Buffer.alloc(32, 7) });
  const store = new HerStore(join(dataDir, "her.db"), { encryptedStore });
  const memoryStore = new MemoryStore(join(dataDir, "memory.json"), store);
  await memoryStore.load();
  cleanups.push(async () => {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const start = () => {
    const engine = engineOf("pc-here", KEYS.here);
    const bridge = new MemorySyncBridge({
      dataDir,
      store,
      memoryStore,
      syncEngine: engine,
      encryptedStore,
    });
    return { engine, bridge };
  };
  return { store, start };
}

const engineOf = (nodeId: string, keys: { privateKeyPem: string; publicKeyPem: string }) =>
  new PeerStateSyncEngine({ nodeId, sharedSecret: SHARED, ...keys });

const about = (name: string, more: Partial<Erased> = {}): Erased => ({
  holds: (text) => text.includes(name),
  holdsTool: () => false,
  ...more,
});
const day = (date: number): string => `2026-12-${date}T10:00:00.000Z`;
const turn = (id: string, name: string, at = day(20)) => ({
  id,
  said: `Did ${name} call?`,
  reply: `${name} has not called.`,
  at,
});

/** What another computer publishes, and this one takes in. */
async function fromAnother(
  { engine, bridge }: { engine: PeerStateSyncEngine; bridge: MemorySyncBridge },
  name: string,
): Promise<void> {
  const other = { originNodeId: "pc-other", updatedAtMs: Date.parse(day(21)), deleted: false };
  const updatedAt = day(21);
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const state = { version: 1, mood: "calm", energy: "steady", trustTier: "familiar", updatedAt };
  engine.mergeRecords([
    {
      ...other,
      key: `state-${name}`,
      namespace: "companion_state",
      value: { ...state, recentTopic: `the boat of ${name}` },
    },
    {
      ...other,
      key: `loop-${name}`,
      namespace: "open_loop",
      value: { id: `loop-${name}`, topic: `call ${name}`, status: "active", expiresAt, updatedAt },
    },
    {
      ...other,
      key: `task-${name}`,
      namespace: "mission_inbox",
      value: {
        taskId: `task-${name}`,
        title: `Mail ${name}`,
        summary: "",
        progress: "",
        status: "running",
        readOnlyMirror: true,
        updatedAt,
      },
    },
  ]);
  expect(await bridge.applyRemoteChanges()).toMatchObject({ applied: 3, rejected: 0 });
}
const shown = (bridge: MemorySyncBridge): string =>
  JSON.stringify([
    bridge.getReplicatedCompanionStates(),
    bridge.getReplicatedOpenLoops(),
    bridge.getReplicatedMissionInboxSummaries(),
  ]);

describe("what his phone and other computers passed on", () => {
  it("loses what is erased, on the disk and in the running sync, and keeps the rest", async () => {
    const { store, start } = await here();
    const { engine, bridge } = start();
    for (const name of ["Marten", "Ingrid"]) {
      await bridge.ingestOfflinePhoneTurns({ deviceId: "phone", turns: [turn(name, name)] });
      await fromAnother({ engine, bridge }, name);
      bridge.publishOpenLoop({
        id: `mine-${name}`,
        topic: `write to ${name}`,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
    }
    for (const name of ["the boat of Marten", "call Marten", "Mail Marten"]) {
      expect(shown(bridge)).toContain(name);
    }
    const devices = { store: () => store, bridge: () => bridge, engine: () => engine };
    const [talk, missions] = [talkPassedOn(devices), missionsPassedOn(devices)];
    // The phone's exchange, what the other computer sent as it is saved and as it came, and what
    // this one has published.
    expect(await talk.find(about("Marten"))).toHaveLength(6);
    expect(await missions.find(about("Marten"))).toHaveLength(2);

    expect(await talk.drop(about("Marten"))).toEqual({ dropped: 6 });
    expect(shown(bridge)).toContain("Mail Marten");
    expect(await missions.drop(about("Marten"))).toEqual({ dropped: 2 });

    for (const running of [bridge, start().bridge]) {
      expect(shown(running)).not.toContain("Marten");
      expect(shown(running)).toContain("call Ingrid");
      expect(running.listSyncedOfflineTurns().map(({ id }) => id)).toEqual(["Ingrid"]);
    }
    const told = engine.allRecords().filter(({ originNodeId }) => originNodeId === "pc-here");
    // The other computer is told to let go of what this one had told it.
    expect(told.map(({ key, deleted }) => [key, deleted])).toEqual([
      ["mine-Marten", true],
      ["mine-Ingrid", false],
    ]);
    expect(JSON.stringify(engine.allRecords(false))).not.toContain("Marten");
    // The phone sends again what it was not told is here.
    const again = await bridge.ingestOfflinePhoneTurns({
      deviceId: "phone",
      turns: [turn("Marten", "Marten")],
    });
    expect(again).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await talk.find(about("Marten"))).toEqual([]);
  });

  it("is emptied while no sync runs, up to the time of the erase", async () => {
    const { store, start } = await here();
    await start().bridge.ingestOfflinePhoneTurns({
      deviceId: "phone",
      turns: [turn("before", "Marten", day(20)), turn("after", "Marten", day(22))],
    });
    const talk = talkPassedOn({ store: () => store, bridge: () => null, engine: () => null });
    // None of these is a message he gave her here, however alike.
    const ofHere = about("Marten", { since: Date.parse(day(1)) });
    expect(await talk.find(ofHere)).toEqual([]);
    expect(await talk.drop(ofHere)).toEqual({ dropped: 0 });

    const until = Date.parse(day(21));
    expect(await talk.drop(about("Marten", { until }))).toEqual({ dropped: 1 });
    expect(
      start()
        .bridge.listSyncedOfflineTurns()
        .map(({ id }) => id),
    ).toEqual(["after"]);
    expect(await talk.drop({ ...EVERYTHING })).toEqual({ dropped: 1 });
    expect(start().bridge.listSyncedOfflineTurns()).toEqual([]);
  });

  it("is not put back by a phone that is being heard", async () => {
    const { store, start } = await here();
    const { engine, bridge } = start();
    await bridge.ingestOfflinePhoneTurns({ deviceId: "phone", turns: [turn("old", "Marten")] });
    const talk = talkPassedOn({ store: () => store, bridge: () => bridge, engine: () => engine });
    const hearing = bridge.ingestOfflinePhoneTurns({
      deviceId: "phone",
      turns: [
        { ...turn("new", "Ingrid"), memories: [{ kind: "fact", text: "Ingrid sails.", tags: [] }] },
      ] as never,
    });
    await talk.drop(about("Marten"));
    await hearing;
    expect(bridge.listSyncedOfflineTurns().map(({ id }) => id)).toEqual(["new"]);
  });
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { PeerStateSyncEngine } from "../src/core/peerSync.ts";
import { HerStore } from "../src/core/store.ts";
import { MemorySyncBridge } from "../src/core/sync/memorySyncBridge.ts";
import { missionsPassedOn, talkPassedOn } from "../src/core/sync/wordsPassedOn.ts";
import { EVERYTHING, type Erased } from "../src/core/wordsKept.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function here() {
  const dataDir = mkdtempSync(join(tmpdir(), "astra-passed-on-"));
  const encryptedStore = new EncryptedStore({ dataDir, key: Buffer.alloc(32, 7) });
  const store = new HerStore(dataDir, { encryptedStore });
  store.open();
  cleanups.push(() => {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const start = () => {
    const engine = new PeerStateSyncEngine({ nodeId: "pc-here", sharedKey: Buffer.alloc(32, 9) });
    const memoryStore = new MemoryStore(dataDir, { encryptedStore });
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
async function fromAnother(bridge: MemorySyncBridge, name: string): Promise<void> {
  const other = { originNodeId: "pc-other", updatedAtMs: Date.parse(day(21)), deleted: false };
  const updatedAt = day(21);
  const expiresAt = new Date(Date.now() + 86_400_000).toISOString();
  const state = { version: 1, mood: "calm", energy: "steady", trustTier: "familiar", updatedAt };
  await bridge.applyRemoteChanges([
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
  ] as never);
}
const shown = (bridge: MemorySyncBridge): string =>
  JSON.stringify([
    bridge.getReplicatedCompanionStates(),
    bridge.getReplicatedOpenLoops(),
    bridge.getReplicatedMissionInboxSummaries(),
  ]);

describe("what his phone and other computers passed on", () => {
  it("loses what is erased, on the disk and in the running sync, and keeps the rest", async () => {
    const { store, start } = here();
    const { engine, bridge } = start();
    for (const name of ["Marten", "Ingrid"]) {
      await bridge.ingestOfflinePhoneTurns({ deviceId: "phone", turns: [turn(name, name)] });
      await fromAnother(bridge, name);
      bridge.publishOpenLoop({
        id: `mine-${name}`,
        topic: `write to ${name}`,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      });
    }
    for (const name of ["Marten", "Ingrid"]) expect(shown(bridge).split(name)).toHaveLength(9);
    const devices = { store: () => store, bridge: () => bridge, engine: () => engine };
    const [talk, missions] = [talkPassedOn(devices), missionsPassedOn(devices)];
    expect(await talk.find(about("Marten"))).toHaveLength(4);
    expect(await missions.find(about("Marten"))).toHaveLength(1);

    expect(await talk.drop(about("Marten"))).toEqual({ dropped: 4 });
    expect(shown(bridge)).toContain("Mail Marten");
    expect(await missions.drop(about("Marten"))).toEqual({ dropped: 1 });

    for (const running of [bridge, start().bridge]) {
      expect(shown(running)).not.toContain("Marten");
      expect(shown(running)).toContain("call Ingrid");
      expect(running.listSyncedOfflineTurns().map(({ id }) => id)).toEqual(["Ingrid"]);
    }
    expect(JSON.stringify(engine.allRecords())).not.toContain("Marten");
    expect(JSON.stringify(engine.allRecords())).toContain("write to Ingrid");
    // The phone sends again what it was not told is here.
    const again = await bridge.ingestOfflinePhoneTurns({
      deviceId: "phone",
      turns: [turn("Marten", "Marten")],
    });
    expect(again).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await talk.find(about("Marten"))).toEqual([]);
  });

  it("is emptied while no sync runs, up to the time of the erase", async () => {
    const { store, start } = here();
    await start().bridge.ingestOfflinePhoneTurns({
      deviceId: "phone",
      turns: [turn("before", "Marten", day(20)), turn("after", "Marten", day(22))],
    });
    const talk = talkPassedOn({ store: () => store, bridge: () => null, engine: () => null });
    // A message he gave her here is never one of these, however alike.
    const here1 = about("Marten", { since: Date.parse(day(1)) });
    expect(await talk.find(here1)).toEqual([]);
    expect(await talk.drop(here1)).toEqual({ dropped: 0 });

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
    const { store, start } = here();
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

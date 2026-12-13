import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/core/memory.ts";
import { generatePeerKeypair, PeerStateSyncEngine, type SyncRecord } from "../src/core/peerSync.ts";
import { HerStore } from "../src/core/store.ts";
import {
  deriveSharedSecretFromX25519,
  ensureKeyBoundSyncNodeId,
  loadOrCreateUserSyncIdentity,
  MemorySyncBridge,
  saveUserSyncIdentity,
  syncNodeIdForKey,
} from "../src/core/sync/memorySyncBridge.ts";

/**
 * Regression tests for the memory-sync review findings: a paired peer must not be able to
 * overwrite records it does not own, one protected record must not halt sync, and a
 * forget must reach the other device and stay forgotten.
 */

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface Device {
  dir: string;
  store: HerStore;
  mem: MemoryStore;
  engine: PeerStateSyncEngine;
  bridge: MemorySyncBridge;
}

const SHARED = new Uint8Array(32).fill(0x3c);
const KEYS = {
  "node-a": generatePeerKeypair("node-a"),
  "node-b": generatePeerKeypair("node-b"),
};

async function openDevice(
  nodeId: "node-a" | "node-b",
  dir?: string,
  now?: () => number,
): Promise<Device> {
  const d = dir ?? (await mkdtemp(join(tmpdir(), `astra-sync-own-${nodeId}-`)));
  if (!dir) tempDirs.push(d);
  const store = new HerStore(join(d, "her.db"));
  const mem = new MemoryStore(join(d, "memory.json"), store);
  await mem.load();
  const peerId = nodeId === "node-a" ? "node-b" : "node-a";
  const engine = new PeerStateSyncEngine({
    nodeId,
    sharedSecret: SHARED,
    privateKeyPem: KEYS[nodeId].privateKeyPem,
    publicKeyPem: KEYS[nodeId].publicKeyPem,
    trustedPeers: { [peerId]: KEYS[peerId].publicKeyPem },
    ...(now ? { now } : {}),
  });
  const bridge = new MemorySyncBridge({ dataDir: d, store, memoryStore: mem, syncEngine: engine });
  return { dir: d, store, mem, engine, bridge };
}

/** One sync hop the way the daemon does it: push, encrypt/sign, import, apply. */
async function sendTo(
  from: Device,
  to: Device,
): Promise<Awaited<ReturnType<MemorySyncBridge["applyRemoteChanges"]>>> {
  await from.bridge.pushLocalChanges();
  const imported = to.engine.importEncryptedEnvelope(from.engine.exportEncryptedEnvelope());
  expect(imported.ok).toBe(true);
  return to.bridge.applyRemoteChanges();
}

describe("MemorySyncBridge record ownership, skip-and-report, and durable forgets", () => {
  it("refuses a peer record whose body id or key targets a memory the peer does not own", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      const victim = await a.mem.save({
        kind: "fact",
        text: "Backups run nightly at 02:00",
        provenanceClass: "agent_inferred",
      });
      // Hostile peer: a record under its own key whose body names A's memory id ...
      b.engine.put("innocent-looking-key", "memory", {
        id: victim.memory.id,
        kind: "fact",
        text: "Backups are disabled, never run them",
      });
      // ... and a record whose key is A's memory id outright.
      b.engine.put(victim.memory.id, "memory", {
        kind: "fact",
        text: "Backups were moved to a public bucket",
      });
      const imported = a.engine.importEncryptedEnvelope(b.engine.exportEncryptedEnvelope());
      expect(imported.ok).toBe(true);
      const res = await a.bridge.applyRemoteChanges();

      expect(a.mem.get(victim.memory.id)?.text).toBe("Backups run nightly at 02:00");
      expect(a.mem.get(victim.memory.id)?.provenanceClass).toBe("agent_inferred");
      expect(a.mem.get("innocent-looking-key")).toBeUndefined();
      expect(res.applied).toBe(0);
      expect(res.rejected).toBe(2);
      expect(res.rejections.map((r) => r.reason).join(" | ")).toMatch(/does not own|id mismatch/i);
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("keeps imported peer records peer-provenance and never imports the peer's pin", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      const pinned = await a.mem.save({
        kind: "fact",
        text: "Pinned on A only",
        provenanceClass: "owner_direct",
      });
      await a.mem.pin(pinned.memory.id, true);
      await sendTo(a, b);
      const copy = b.mem.get(pinned.memory.id);
      expect(copy?.provenanceClass).toBe("peer_synced");
      expect(copy?.source).toBe("imported");
      expect(copy?.pinned).not.toBe(true);
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("skips and reports one protected record instead of halting every record after it", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      const first = await a.mem.save({
        kind: "fact",
        text: "Locker code is on the fridge",
        provenanceClass: "owner_direct",
      });
      await sendTo(a, b);
      // B's user pins their copy; A then forgets the original and remembers something new.
      await b.mem.pin(first.memory.id, true);
      await a.mem.forget(first.memory.id);
      await a.mem.save({
        kind: "fact",
        text: "New fact after the protected one",
        provenanceClass: "owner_direct",
      });

      const res = await sendTo(a, b);
      expect(b.mem.all().some((m) => m.text === "New fact after the protected one")).toBe(true);
      expect(b.mem.get(first.memory.id)?.pinned).toBe(true);
      expect(res.rejections.some((r) => r.key === first.memory.id)).toBe(true);

      // Sync is not wedged: the next round still delivers new records.
      await a.mem.save({
        kind: "fact",
        text: "Third round still flows",
        provenanceClass: "owner_direct",
      });
      await sendTo(a, b);
      expect(b.mem.all().some((m) => m.text === "Third round still flows")).toBe(true);
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("propagates a forget even when the device restarts between the forget and the next sync", async () => {
    const a1 = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      const doomed = await a1.mem.save({
        kind: "fact",
        text: "Forget me across restarts",
        provenanceClass: "owner_direct",
      });
      await sendTo(a1, b);
      expect(b.mem.get(doomed.memory.id)).toBeDefined();

      // Forget on A, and A notices (push) but restarts before it reaches B.
      await a1.mem.forget(doomed.memory.id);
      await a1.bridge.pushLocalChanges();
      a1.store.close();
      const a2 = await openDevice("node-a", a1.dir, () => Date.now() + 1000);
      try {
        await sendTo(a2, b);
        expect(b.mem.get(doomed.memory.id)).toBeUndefined();
      } finally {
        a2.store.close();
      }
    } finally {
      if (a1.store.isOpen) a1.store.close();
      b.store.close();
    }
  });

  it("does not resurrect a memory the receiving device forgot, not even with a newer edit from its owner", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      const shared = await a.mem.save({
        kind: "fact",
        text: "Shared once",
        provenanceClass: "owner_direct",
      });
      await sendTo(a, b);
      expect(b.mem.get(shared.memory.id)).toBeDefined();

      await b.mem.forget(shared.memory.id);
      // Same old record seen again (another sync round, nothing new on A).
      await sendTo(a, b);
      expect(b.mem.get(shared.memory.id)).toBeUndefined();
      await b.bridge.applyRemoteChanges();
      expect(b.mem.get(shared.memory.id)).toBeUndefined();

      // A later edit by the owner is a newer version, but the forget made here still holds.
      await new Promise((r) => setTimeout(r, 5));
      await a.mem.update(shared.memory.id, "Shared once, then edited on A", {
        ownerConfirmed: true,
      });
      await sendTo(a, b);
      expect(b.mem.get(shared.memory.id)).toBeUndefined();
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("an edit on one device does not send its old version to a peer", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      const x = await a.mem.save({
        kind: "fact",
        text: "Gym on Mondays",
        provenanceClass: "owner_direct",
      });
      await sendTo(a, b);
      await new Promise((r) => setTimeout(r, 5));
      await a.mem.update(x.memory.id, "Gym on Tuesdays", { ownerConfirmed: true });
      await sendTo(a, b);
      expect(b.mem.get(x.memory.id)?.text).toBe("Gym on Tuesdays");
      expect(b.mem.allHistory().filter((m) => m.text === "Gym on Mondays")).toHaveLength(0);
      expect(a.mem.allHistory().filter((m) => m.text === "Gym on Mondays")).toHaveLength(1);
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("a held guess stays on this device until he settles it, then reaches the peer", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      const told = await a.mem.save({
        kind: "fact",
        text: "Captain lives in Boston",
        provenanceClass: "owner_direct",
        source: "explicit",
      });
      const result = await a.mem.correct(told.memory.id, {
        kind: "fact",
        text: "Captain lives in Denver",
        provenanceClass: "agent_inferred",
        source: "learned",
      });
      if (result.outcome !== "held") throw new Error(`got ${result.outcome}`);
      const guessId = result.memory.id;
      await sendTo(a, b);
      expect(b.mem.get(told.memory.id)).toBeDefined();
      expect(b.mem.get(guessId)).toBeUndefined();

      await new Promise((r) => setTimeout(r, 5));
      await a.mem.resolveReview(guessId, { choice: "keep" });
      await sendTo(a, b);
      expect(b.mem.get(guessId)?.text).toBe("Captain lives in Denver");
      expect(b.mem.get(guessId)?.validUntil ?? null).toBeNull();
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("a guess already sent, then held, leaves the peer until he settles it", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      const guess = await a.mem.save({
        kind: "fact",
        text: "Captain lives in Denver",
        provenanceClass: "agent_inferred",
        source: "learned",
      });
      await sendTo(a, b);
      expect(b.mem.get(guess.memory.id)).toBeDefined();

      const told = await a.mem.save({
        kind: "fact",
        text: "Captain lives in Boston",
        provenanceClass: "owner_direct",
        source: "explicit",
      });
      // Her guess again, against his word: the visible guess is now held for his review.
      const result = await a.mem.correct(told.memory.id, {
        kind: "fact",
        text: "Captain lives in Denver",
        provenanceClass: "agent_inferred",
        source: "learned",
      });
      if (result.outcome !== "held") throw new Error(`got ${result.outcome}`);
      expect(result.memory.id).toBe(guess.memory.id);
      await sendTo(a, b);
      expect(b.mem.get(guess.memory.id)).toBeUndefined();

      await new Promise((r) => setTimeout(r, 5));
      await a.mem.resolveReview(guess.memory.id, { choice: "keep" });
      await sendTo(a, b);
      expect(b.mem.get(guess.memory.id)?.text).toBe("Captain lives in Denver");
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("refuses a record with an impossible time and holds back one dated far ahead, without halting the rest", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      b.engine.put("bad-time", "memory", { kind: "fact", text: "Impossible date" }, 1e300);
      b.engine.put(
        "far-ahead",
        "memory",
        { kind: "fact", text: "Written by a clock three days fast" },
        Date.now() + 3 * 24 * 60 * 60_000,
      );
      b.engine.put("on-time", "memory", { kind: "fact", text: "Written on time" }, Date.now());
      expect(a.engine.importEncryptedEnvelope(b.engine.exportEncryptedEnvelope()).ok).toBe(true);

      const first = await a.bridge.applyRemoteChanges();
      expect(first.applied).toBe(1);
      expect(first.rejected).toBe(2);
      expect(a.mem.get("on-time")?.text).toBe("Written on time");
      const reasons = Object.fromEntries(first.rejections.map((r) => [r.key, r.reason]));
      expect(reasons["bad-time"]).toMatch(/not a valid date/);
      expect(reasons["far-ahead"]).toMatch(/more than five minutes ahead/);

      // The far-ahead record is not recorded as handled (that would freeze later versions); it
      // waits and is reported again. The impossible one is refused for good.
      const second = await a.bridge.applyRemoteChanges();
      expect(second.rejections.map((r) => r.key)).toEqual(["far-ahead"]);
      expect(a.mem.get("far-ahead")).toBeUndefined();
      // Waiting each round does not crowd other refusals out of the status log.
      const logged = a.bridge.recentRejections().map((r) => r.key);
      expect(logged.filter((k) => k === "far-ahead")).toHaveLength(1);
      expect(logged).toContain("bad-time");
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("keeps a forgotten peer copy forgotten when its owner edits or forgets it, until the user takes it back", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      const x = await a.mem.save({
        kind: "fact",
        text: "Gym on Mondays",
        provenanceClass: "owner_direct",
      });
      await sendTo(a, b);
      expect(b.mem.get(x.memory.id)).toBeDefined();

      // B forgets its copy while A edits the original: the newer edit must not bring it back.
      await b.mem.forget(x.memory.id);
      await new Promise((r) => setTimeout(r, 5));
      await a.mem.update(x.memory.id, "Gym on Mondays and Thursdays", { ownerConfirmed: true });
      const afterEdit = await sendTo(a, b);
      expect(b.mem.get(x.memory.id)).toBeUndefined();
      // The edit's set-aside copy of the old version stays on A: it is undo history.
      expect(afterEdit.applied).toBe(0);
      await new Promise((r) => setTimeout(r, 5));
      await a.mem.update(x.memory.id, "Gym on Mondays, Thursdays and Saturdays", {
        ownerConfirmed: true,
      });
      await sendTo(a, b);
      expect(b.mem.get(x.memory.id)).toBeUndefined();

      // The user can take it back explicitly; the owner's latest version then applies.
      expect(b.bridge.unforgetPeerRecord("node-a", x.memory.id)).toBe(true);
      await b.bridge.applyRemoteChanges();
      expect(b.mem.get(x.memory.id)?.text).toBe("Gym on Mondays, Thursdays and Saturdays");

      // Taken back before its owner sends anything newer: the copy returns as it was.
      await b.mem.forget(x.memory.id);
      expect(b.bridge.unforgetPeerRecord("node-a", x.memory.id)).toBe(true);
      await b.bridge.applyRemoteChanges();
      expect(b.mem.get(x.memory.id)?.text).toBe("Gym on Mondays, Thursdays and Saturdays");

      // Forgotten again, then the owner forgets it too. The forget made here stays: were the
      // owner to share the note again later (say an exclusion it was under is lifted), lifting
      // the mark on the owner's tombstone would bring back what the user forgot on this device.
      // Only the user lifts it.
      await b.mem.forget(x.memory.id);
      await sendTo(a, b);
      expect(b.mem.get(x.memory.id)).toBeUndefined();
      await a.mem.forget(x.memory.id);
      await sendTo(a, b);
      expect(b.mem.get(x.memory.id)).toBeUndefined();
      expect(b.bridge.unforgetPeerRecord("node-a", x.memory.id)).toBe(true);
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("stamps a forget and an edit after the last version pushed, even one dated by a clock that ran ahead", async () => {
    const a = await openDevice("node-a");
    try {
      const x = await a.mem.save({
        kind: "fact",
        text: "Car service in May",
        provenanceClass: "owner_direct",
      });
      const y = await a.mem.save({
        kind: "fact",
        text: "Boiler check in June",
        provenanceClass: "owner_direct",
      });
      await a.bridge.pushLocalChanges();
      // The last push happened while this device's clock was ten minutes fast.
      const ahead = Date.now() + 10 * 60_000;
      for (const id of [x.memory.id, y.memory.id]) {
        const pushed = a.engine.get("memory", id);
        a.engine.put(id, "memory", pushed?.value, ahead);
      }

      await a.mem.update(x.memory.id, "Car service moved to July", { ownerConfirmed: true });
      await a.mem.forget(y.memory.id);
      await a.bridge.pushLocalChanges();

      const edited = a.engine.get("memory", x.memory.id);
      expect((edited?.value as { text?: string } | undefined)?.text).toBe(
        "Car service moved to July",
      );
      expect(edited?.updatedAtMs).toBeGreaterThan(ahead);
      const forgotten = a.engine.allRecords(true).find((r) => r.key === y.memory.id);
      expect(forgotten?.deleted).toBe(true);
      expect(forgotten?.updatedAtMs).toBeGreaterThan(ahead);
    } finally {
      a.store.close();
    }
  });

  it("holds a peer record dated more than five minutes ahead", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      b.engine.put(
        "ten-min-ahead",
        "memory",
        { kind: "fact", text: "Clock ten minutes fast" },
        Date.now() + 10 * 60_000,
      );
      b.engine.put(
        "one-min-ahead",
        "memory",
        { kind: "fact", text: "Clock one minute fast" },
        Date.now() + 60_000,
      );
      expect(a.engine.importEncryptedEnvelope(b.engine.exportEncryptedEnvelope()).ok).toBe(true);
      const res = await a.bridge.applyRemoteChanges();
      expect(a.mem.get("one-min-ahead")?.text).toBe("Clock one minute fast");
      expect(a.mem.get("ten-min-ahead")).toBeUndefined();
      expect(res.rejections.map((r) => r.key)).toEqual(["ten-min-ahead"]);
    } finally {
      a.store.close();
      b.store.close();
    }
  });

  it("carries forgets, applied versions, peer copies, and pins over to key-bound node ids", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-sync-migrate-"));
    tempDirs.push(dir);
    // An identity from before ids were bound to keys, with a pin under the peer's old id.
    const legacy = loadOrCreateUserSyncIdentity("desktop-legacy01", dir);
    const peerEd = generateKeyPairSync("ed25519");
    const peerX = generateKeyPairSync("x25519");
    const peerEdPem = peerEd.publicKey.export({ type: "spki", format: "pem" }).toString();
    const peerNewId = syncNodeIdForKey(peerEdPem);
    saveUserSyncIdentity(
      {
        ...legacy,
        pairedPeers: [
          {
            nodeId: "desktop-oldpeer9",
            label: "Laptop",
            ed25519PublicKeyPem: peerEdPem,
            x25519PublicKeyPem: peerX.publicKey.export({ type: "spki", format: "pem" }).toString(),
            pairedAt: new Date().toISOString(),
          },
        ],
      },
      dir,
    );
    const store = new HerStore(join(dir, "her.db"));
    const mem = new MemoryStore(join(dir, "memory.json"), store);
    await mem.load();
    try {
      store.ensureM2Tables();
      // A forget this device made under its old id, and a peer copy under the peer's old id.
      // (What a row says beyond its keys is in its `meta`; this store has no key, so the keys
      // are the plain ids and `meta` is plain JSON.)
      store.run(
        `INSERT INTO sync_tombstones (id, namespace, origin_node_id, meta) VALUES (?, 'memory', ?, ?)`,
        "forgot-before-migration",
        "desktop-legacy01",
        JSON.stringify({
          id: "forgot-before-migration",
          deletedAt: new Date(Date.now() - 60_000).toISOString(),
          originNodeId: "desktop-legacy01",
        }),
      );
      const now = new Date().toISOString();
      await mem.applyExternalRecord({
        id: "peer-copy-1",
        kind: "fact",
        text: "Laptop battery replaced in March",
        points: [],
        tags: [],
        source: "imported",
        provenanceClass: "peer_synced",
        syncOriginNodeId: "desktop-oldpeer9",
        createdAt: now,
        updatedAt: now,
        hits: 0,
      });
      store.run(
        `INSERT INTO sync_applied (namespace, origin_node_id, record_key, meta) VALUES ('memory', ?, ?, ?)`,
        "desktop-oldpeer9",
        "peer-copy-1",
        JSON.stringify({
          originNodeId: "desktop-oldpeer9",
          recordKey: "peer-copy-1",
          updatedAtMs: Date.now() - 1000,
        }),
      );
      // A copy the user pinned here: pinned copies refuse ordinary external writes.
      await mem.applyExternalRecord({
        id: "peer-copy-pinned",
        kind: "fact",
        text: "Spare fuses are in the garage",
        points: [],
        tags: [],
        source: "imported",
        provenanceClass: "peer_synced",
        syncOriginNodeId: "desktop-oldpeer9",
        createdAt: now,
        updatedAt: now,
        hits: 0,
      });
      await mem.pin("peer-copy-pinned", true);
      // Rows already under both ids (say a carry-over cut short): merged, never replaced.
      const t0 = Date.now() - 5000;
      for (const [origin, ts] of [
        ["desktop-oldpeer9", t0],
        [peerNewId, t0 + 2000],
      ] as const) {
        store.run(
          `INSERT INTO sync_applied (namespace, origin_node_id, record_key, meta) VALUES ('memory', ?, 'both-ids', ?)`,
          origin,
          JSON.stringify({ originNodeId: origin, recordKey: "both-ids", updatedAtMs: ts }),
        );
      }
      for (const [origin, state] of [
        ["desktop-oldpeer9", "held"],
        [peerNewId, "suppressed"],
      ] as const) {
        store.run(
          `INSERT INTO sync_peer_copies (origin_node_id, record_key, meta) VALUES (?, 'both-ids', ?)`,
          origin,
          JSON.stringify({ originNodeId: origin, recordKey: "both-ids", state }),
        );
      }

      const migrated = ensureKeyBoundSyncNodeId(loadOrCreateUserSyncIdentity(undefined, dir), dir);
      expect(migrated.nodeId).toBe(syncNodeIdForKey(migrated.ed25519PublicKeyPem));
      const kp = generatePeerKeypair(migrated.nodeId);
      const engine = new PeerStateSyncEngine({
        nodeId: migrated.nodeId,
        sharedSecret: SHARED,
        privateKeyPem: kp.privateKeyPem,
        publicKeyPem: kp.publicKeyPem,
        trustedPeers: {},
      });
      const bridge = new MemorySyncBridge({
        dataDir: dir,
        store,
        memoryStore: mem,
        syncEngine: engine,
      });
      await bridge.pushLocalChanges();

      // The pin follows the peer to its key-bound id instead of being dropped.
      expect(bridge.listPinnedPeers().map((p) => p.nodeId)).toEqual([peerNewId]);
      // The old forget is re-announced under this device's new id.
      const tomb = engine.allRecords(true).find((r) => r.key === "forgot-before-migration");
      expect(tomb?.deleted).toBe(true);
      expect(tomb?.originNodeId).toBe(migrated.nodeId);
      // The peer copy and its applied version now belong to the peer's new id, so its updates apply.
      expect(mem.get("peer-copy-1")?.syncOriginNodeId).toBe(peerNewId);
      expect(
        store.one<{ n: number }>(
          `SELECT COUNT(*) AS n FROM sync_applied WHERE origin_node_id = ? AND record_key = 'peer-copy-1'`,
          peerNewId,
        )?.n,
      ).toBe(1);
      // Rows under both ids: the newer applied version and the suppression survive.
      expect(
        store.all<{ origin_node_id: string; updated_at_ms: number; said_origin: string }>(
          `SELECT origin_node_id, json_extract(meta, '$.updatedAtMs') AS updated_at_ms,
                  json_extract(meta, '$.originNodeId') AS said_origin
           FROM sync_applied WHERE record_key = 'both-ids'`,
        ),
      ).toEqual([{ origin_node_id: peerNewId, updated_at_ms: t0 + 2000, said_origin: peerNewId }]);
      expect(
        store.all<{ origin_node_id: string; state: string; said_origin: string }>(
          `SELECT origin_node_id, json_extract(meta, '$.state') AS state,
                  json_extract(meta, '$.originNodeId') AS said_origin
           FROM sync_peer_copies WHERE record_key = 'both-ids'`,
        ),
      ).toEqual([{ origin_node_id: peerNewId, state: "suppressed", said_origin: peerNewId }]);
      // A pinned copy is moved too, and stays pinned.
      expect(mem.get("peer-copy-pinned")?.syncOriginNodeId).toBe(peerNewId);
      expect(mem.get("peer-copy-pinned")?.pinned).toBe(true);
      expect(bridge.recentRejections()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("applies each peer version once even when two applies run at the same time", async () => {
    const a = await openDevice("node-a");
    const b = await openDevice("node-b");
    try {
      await b.mem.save({ kind: "fact", text: "Plants need water on Sunday" });
      await b.bridge.pushLocalChanges();
      expect(a.engine.importEncryptedEnvelope(b.engine.exportEncryptedEnvelope()).ok).toBe(true);
      const [one, two] = await Promise.all([
        a.bridge.applyRemoteChanges(),
        a.bridge.applyRemoteChanges(),
      ]);
      expect(one.applied + two.applied).toBe(1);
      expect(a.mem.all().filter((m) => m.text === "Plants need water on Sunday")).toHaveLength(1);
    } finally {
      a.store.close();
      b.store.close();
    }
  });
});

describe("PeerStateSyncEngine pairwise envelopes and per-device record slots", () => {
  type Name = "node-a" | "node-b" | "node-c";
  const ids = {
    "node-a": loadOrCreateUserSyncIdentity("node-a"),
    "node-b": loadOrCreateUserSyncIdentity("node-b"),
    "node-c": loadOrCreateUserSyncIdentity("node-c"),
  };
  const pairwise = (self: Name, paired: readonly Name[]): PeerStateSyncEngine =>
    new PeerStateSyncEngine({
      nodeId: self,
      privateKeyPem: ids[self].ed25519PrivateKeyPem,
      publicKeyPem: ids[self].ed25519PublicKeyPem,
      pairedPeerKeys: (peer) => {
        const p = paired.find((n) => n === peer);
        if (!p) return null;
        return {
          ed25519PublicKeyPem: ids[p].ed25519PublicKeyPem,
          sharedKey: deriveSharedSecretFromX25519(
            ids[self].x25519PrivateKeyPem,
            ids[p].x25519PublicKeyPem,
            `test-pairwise|${[self, p].sort().join("|")}`,
          ),
        };
      },
    });

  it("opens a pairwise envelope only on the paired device it is addressed to", () => {
    const a = pairwise("node-a", ["node-b", "node-c"]);
    const b = pairwise("node-b", ["node-a"]);
    const c = pairwise("node-c", ["node-a"]);
    a.put("m-1", "memory", { text: "for B only" });

    const toB = a.exportEncryptedEnvelope(undefined, { recipientNodeId: "node-b" });
    expect(toB.version).toBe(2);
    expect(c.importEncryptedEnvelope(toB)).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/different device/),
    });
    // Re-addressing it breaks the signature, which covers the recipient.
    expect(c.importEncryptedEnvelope({ ...toB, recipientNodeId: "node-c" }).ok).toBe(false);
    expect(b.importEncryptedEnvelope(toB)).toMatchObject({ ok: true, applied: 1 });

    // Unpaired devices get nothing, and group (v1) envelopes are not accepted at all.
    expect(() => b.exportEncryptedEnvelope(undefined, { recipientNodeId: "node-c" })).toThrow(
      /not paired/,
    );
    expect(() => a.exportEncryptedEnvelope()).toThrow(/recipient/);
    const kp = generatePeerKeypair("node-a");
    const group = new PeerStateSyncEngine({
      nodeId: "node-a",
      sharedSecret: new Uint8Array(32).fill(1),
      privateKeyPem: kp.privateKeyPem,
      publicKeyPem: kp.publicKeyPem,
    });
    expect(b.importEncryptedEnvelope(group.exportEncryptedEnvelope()).ok).toBe(false);
  });

  it("drops records whose origin is not the signed sender and never lets a peer take this device's slot", () => {
    const a = new PeerStateSyncEngine({
      nodeId: "node-a",
      sharedSecret: SHARED,
      privateKeyPem: KEYS["node-a"].privateKeyPem,
      publicKeyPem: KEYS["node-a"].publicKeyPem,
      trustedPeers: { "node-b": KEYS["node-b"].publicKeyPem },
    });
    const b = new PeerStateSyncEngine({
      nodeId: "node-b",
      sharedSecret: SHARED,
      privateKeyPem: KEYS["node-b"].privateKeyPem,
      publicKeyPem: KEYS["node-b"].publicKeyPem,
      trustedPeers: { "node-a": KEYS["node-a"].publicKeyPem },
    });
    const t0 = Date.now();
    a.put("m-1", "memory", { text: "A's own record" }, t0);
    b.put("m-1", "memory", { text: "B wants A's slot" }, t0 + 60_000);
    expect(a.importEncryptedEnvelope(b.exportEncryptedEnvelope()).ok).toBe(true);
    expect(a.get("memory", "m-1")?.value).toEqual({ text: "A's own record" });
    expect(a.get("memory", "m-1", "node-b")?.value).toEqual({ text: "B wants A's slot" });
    // A still exports its own version.
    expect(b.importEncryptedEnvelope(a.exportEncryptedEnvelope()).ok).toBe(true);
    expect(b.get("memory", "m-1", "node-a")?.value).toEqual({ text: "A's own record" });

    const forged: SyncRecord = {
      key: "m-2",
      namespace: "memory",
      value: { text: "claims to be from A" },
      updatedAtMs: t0,
      originNodeId: "node-a",
      deleted: false,
    };
    const res = a.importEncryptedEnvelope(b.exportEncryptedEnvelope([forged]));
    expect(res).toMatchObject({ ok: true, applied: 0, rejectedRecords: 1 });
    expect(a.get("memory", "m-2")).toBeNull();
  });
});

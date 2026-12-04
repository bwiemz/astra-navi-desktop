import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/core/memory.ts";
import { generatePeerKeypair, PeerStateSyncEngine, type SyncRecord } from "../src/core/peerSync.ts";
import { HerStore } from "../src/core/store.ts";
import {
  deriveSharedSecretFromX25519,
  loadOrCreateUserSyncIdentity,
  MemorySyncBridge,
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

  it("does not resurrect a memory the receiving device forgot, but does take a newer edit from its owner", async () => {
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

      // A later edit by the owner is a newer version, so it is delivered again.
      await new Promise((r) => setTimeout(r, 5));
      await a.mem.update(shared.memory.id, "Shared once, then edited on A", {
        ownerConfirmed: true,
      });
      await sendTo(a, b);
      expect(b.mem.get(shared.memory.id)?.text).toBe("Shared once, then edited on A");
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
      expect(reasons["far-ahead"]).toMatch(/more than a day ahead/);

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

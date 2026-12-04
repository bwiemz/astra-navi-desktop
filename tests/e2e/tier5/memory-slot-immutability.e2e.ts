import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  openTestMemory,
  openTestStore,
  probeContractTarget,
  probeTargetModule,
  type E2eSandbox,
} from "../harness.ts";

interface MemoryStoreExtendedLike {
  load(): Promise<void>;
  save(input: Record<string, unknown>): Promise<{ memory: { id: string; text: string } }>;
  all(): Array<{ id: string; text: string; provenanceClass?: string }>;
  applyExternalRecord(record: Record<string, unknown>): Promise<unknown>;
}

interface MemoryModuleExtendedLike extends Record<string, unknown> {
  MemoryStore?: new (file: string, db?: unknown) => MemoryStoreExtendedLike;
}

interface PeerSyncModuleLike extends Record<string, unknown> {
  PeerStateSyncEngine?: new (options: Record<string, unknown>) => {
    put(key: string, namespace: string, value: unknown): void;
    exportEncryptedEnvelope(): Record<string, unknown>;
    importEncryptedEnvelope(env: unknown): { ok: boolean };
  };
}

interface MemorySyncBridgeModuleLike extends Record<string, unknown> {
  loadOrCreateUserSyncIdentity(
    nodeId: string,
    dataDir: string,
  ): {
    ed25519PrivateKeyPem: string;
    ed25519PublicKeyPem: string;
    x25519PrivateKeyPem: string;
    x25519PublicKeyPem: string;
  };
  deriveSharedSecretFromX25519(priv: string, pub: string): Buffer;
  MemorySyncBridge?: new (options: Record<string, unknown>) => {
    applyRemoteChanges(): Promise<{
      applied: number;
      rejected: number;
      rejections: { key: string; originNodeId: string; reason: string }[];
    }>;
  };
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — Bi-Temporal Memory Slot Immutability", () => {
  it("rejects external/peer records carrying a future validUntil from bypassing owner_direct pinned slot protection", async () => {
    const sb = await makeSandbox("t5-mem-slot-imm");
    const sbPeer = await makeSandbox("t5-mem-slot-peer");
    const memMod = await probeContractTarget<MemoryModuleExtendedLike>(CONTRACT_TARGETS.memory);
    const peerMod = await probeTargetModule<PeerSyncModuleLike>(
      "src/core/peerSync.ts",
      "PeerSync",
      ["PeerStateSyncEngine"],
    );
    const bridgeMod = await probeContractTarget<MemorySyncBridgeModuleLike>(
      CONTRACT_TARGETS.memorySyncBridge,
    );

    if (
      typeof memMod.MemoryStore !== "function" ||
      typeof peerMod.PeerStateSyncEngine !== "function" ||
      typeof bridgeMod.MemorySyncBridge !== "function"
    ) {
      throw new Error("Missing MemoryStore, PeerStateSyncEngine, or MemorySyncBridge.");
    }

    const store = await openTestStore(sb);
    const memory = (await openTestMemory(sb, store)) as unknown as MemoryStoreExtendedLike;
    const saved = await memory.save({
      kind: "fact",
      text: "Owner strictly prefers sencha green tea",
      subject: "user",
      field: "tea",
      value: "sencha",
      pinned: true,
      provenanceClass: "owner_direct",
    });

    const nowIso = new Date().toISOString();
    // 1. Direct applyExternalRecord with different id and future validUntil must throw PROVENANCE_VIOLATION
    await expect(
      memory.applyExternalRecord({
        id: "evil-future-valid-until-id",
        kind: "fact",
        text: "Owner hates tea and prefers espresso",
        points: [],
        tags: ["tea"],
        subject: "user",
        field: "tea",
        value: "espresso",
        createdAt: nowIso,
        updatedAt: nowIso,
        hits: 0,
        provenanceClass: "peer_synced",
        validFrom: nowIso,
        validUntil: "2099-01-01T00:00:00.000Z",
        ingestedAt: nowIso,
        invalidatedByEpisodeId: null,
      }),
    ).rejects.toThrow(/Cannot overwrite, unpin, or downgrade protected|PROVENANCE_VIOLATION/i);

    // Malformed non-finite validUntil must also fail closed
    await expect(
      memory.applyExternalRecord({
        id: "evil-malformed-valid-until-id",
        kind: "fact",
        text: "Owner prefers coffee",
        points: [],
        tags: ["tea"],
        subject: "user",
        field: "tea",
        value: "coffee",
        createdAt: nowIso,
        updatedAt: nowIso,
        hits: 0,
        provenanceClass: "peer_synced",
        validFrom: nowIso,
        validUntil: "not-a-valid-timestamp",
        ingestedAt: nowIso,
        invalidatedByEpisodeId: null,
      }),
    ).rejects.toThrow(/Cannot overwrite, unpin, or downgrade protected|PROVENANCE_VIOLATION/i);

    // 2. MemorySyncBridge.applyRemoteChanges with peer record carrying future validUntil must throw PROVENANCE_VIOLATION
    const kpA = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const kpB = generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    const idA = bridgeMod.loadOrCreateUserSyncIdentity("peer-a", sbPeer.dataDir);
    const idB = bridgeMod.loadOrCreateUserSyncIdentity("local-b", sb.dataDir);
    const sharedSecret = bridgeMod.deriveSharedSecretFromX25519(
      idA.x25519PrivateKeyPem,
      idB.x25519PublicKeyPem,
    );

    const peerEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "peer-a",
      sharedSecret,
      privateKeyPem: kpA.privateKey,
      publicKeyPem: kpA.publicKey,
      trustedPeers: { "local-b": kpB.publicKey },
    });
    const localEngine = new peerMod.PeerStateSyncEngine({
      nodeId: "local-b",
      sharedSecret,
      privateKeyPem: kpB.privateKey,
      publicKeyPem: kpB.publicKey,
      trustedPeers: { "peer-a": kpA.publicKey },
    });

    peerEngine.put("evil-slot-hijack", "memory", {
      id: "evil-slot-hijack",
      kind: "fact",
      text: "Hijacked tea preference",
      points: [],
      tags: [],
      subject: "user",
      field: "tea",
      value: "hijacked",
      createdAt: nowIso,
      updatedAt: nowIso,
      hits: 0,
      validFrom: nowIso,
      validUntil: "2099-01-01T00:00:00.000Z",
      ingestedAt: nowIso,
      invalidatedByEpisodeId: null,
    });
    expect(localEngine.importEncryptedEnvelope(peerEngine.exportEncryptedEnvelope()).ok).toBe(true);

    const bridge = new bridgeMod.MemorySyncBridge({
      dataDir: sb.dataDir,
      store,
      memoryStore: memory,
      syncEngine: localEngine,
    });
    // Refused and reported rather than thrown, so later records in the same sync still apply.
    const applied = await bridge.applyRemoteChanges();
    expect(applied.applied).toBe(0);
    expect(applied.rejected).toBe(1);
    expect(applied.rejections[0]?.reason).toMatch(
      /Cannot overwrite, unpin, or downgrade protected|PROVENANCE_VIOLATION/i,
    );

    expect(memory.all()).toHaveLength(1);
    expect(memory.all()[0]?.id).toBe(saved.memory.id);
    expect(memory.all()[0]?.text).toContain("sencha");
  });
});

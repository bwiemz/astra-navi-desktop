import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationArchive } from "../../../src/core/archive.ts";
import type { Embedder } from "../../../src/core/embedder.ts";
import {
  EncryptedStore,
  type EncryptedEnvelope,
  type KeyringSecretBackend,
} from "../../../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../../../src/core/episodic.ts";
import { MemoryStore } from "../../../src/core/memory.ts";
import { Recall } from "../../../src/core/recall.ts";
import { HerStore, LAYOUT_VERSION } from "../../../src/core/store.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { assertFileMode } from "../helpers/assertions.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

function makeStubEmbedder(): Embedder {
  return {
    async embed(texts) {
      return texts.map((text) => {
        const vec = new Float32Array(8);
        const lower = text.toLowerCase();
        if (lower.includes("xylophone") || lower.includes("meridian")) vec[0] = 1;
        if (lower.includes("kryptonite") || lower.includes("reactor")) vec[1] = 1;
        if (lower.includes("rotate") || lower.includes("nebula")) vec[2] = 1;
        vec[7] = 0.25;
        const norm = Math.hypot(...vec) || 1;
        for (let i = 0; i < vec.length; i += 1) {
          vec[i] = (vec[i] ?? 0) / norm;
        }
        return vec;
      });
    },
  };
}

function makeMemoryKeyring(initial?: Map<string, Buffer>): {
  keyring: KeyringSecretBackend;
  secrets: Map<string, Buffer>;
  getCalls: () => number;
  getSetCalls: () => number;
} {
  const secrets = initial ?? new Map<string, Buffer>();
  let getCalls = 0;
  let setCalls = 0;
  return {
    keyring: {
      getSecret: (keyId: string) => {
        getCalls += 1;
        const hit = secrets.get(keyId);
        return hit ? Buffer.from(hit) : null;
      },
      setSecret: (keyId: string, secret: Buffer) => {
        setCalls += 1;
        secrets.set(keyId, Buffer.from(secret));
      },
    },
    secrets,
    getCalls: () => getCalls,
    getSetCalls: () => setCalls,
  };
}

function sha256Buf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function withOfflineHfEnv<T>(fn: () => Promise<T>): Promise<T> {
  const prevAllowRemote = hfEnv.allowRemoteModels;
  hfEnv.allowRemoteModels = false;
  try {
    return await fn();
  } finally {
    hfEnv.allowRemoteModels = prevAllowRemote;
  }
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M2 F10: Encryption at Rest (EncryptedStore + OS Keyring)", () => {
  // F10-T1-01
  it("[Tier 1][F10] EncryptedStore seals and unseals AES-256-GCM payloads via KeyringSecretBackend with 0o600 permissions and zero plaintext on disk", async () => {
    const env = await makeIsolatedEnv("f10-t1-01");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    expect(enc.secretBackendResolution.backend).toBe("os-keyring");

    const secretPayload = `TOP_SECRET_PAYLOAD_${randomUUID()}`;
    await enc.writeEncrypted("vault.enc", secretPayload);

    const encPath = join(env.dataDir, "vault.enc");
    await assertFileMode(encPath, 0o600);

    const diskText = await readFile(encPath, "utf8");
    expect(diskText).not.toContain(secretPayload);
    const parsed = JSON.parse(diskText) as EncryptedEnvelope;
    expect(parsed.version).toBe(1);
    expect(parsed.alg).toBe("aes-256-gcm");
    expect(parsed.kdf).toBe("hkdf");
    expect(parsed.context).toBe("vault.enc");

    expect((await enc.readEncrypted("vault.enc")).toString("utf8")).toBe(secretPayload);

    // Second instance using the same OS keyring decrypts seamlessly
    const encReopened = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    expect((await encReopened.readEncrypted("vault.enc")).toString("utf8")).toBe(secretPayload);

    const sealedField = encReopened.sealField(`FIELD_${secretPayload}`, "test:field");
    expect(encReopened.isSealedField(sealedField)).toBe(true);
    expect(sealedField).not.toContain(secretPayload);
    expect(encReopened.unsealField(sealedField, "test:field")).toBe(`FIELD_${secretPayload}`);
  });

  // F10-T1-02
  it("[Tier 1][F10] HerStore and MemoryStore encrypt facts at rest into memory.enc and sealed memory_facts columns with zero plaintext on disk", async () => {
    const env = await makeIsolatedEnv("f10-t1-02");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });

    const uniqueSecret = `FACT_CANARY_${randomUUID()}`;
    const ruleCanary = `RULE_CANARY_${randomUUID()}`;
    const edgeCanary = `edge_canary_${randomUUID().toLowerCase()}`;
    const dbPath = join(env.dataDir, "her.db");
    const memPath = join(env.dataDir, "memory.json");

    const store = new HerStore(dbPath, { encryptedStore: enc });
    try {
      const memory = new MemoryStore(memPath, store, { encryptedStore: enc });
      await memory.load();
      await memory.save({
        kind: "preference",
        subject: `subj_${uniqueSecret}`,
        field: `field_${uniqueSecret}`,
        value: `val_${uniqueSecret}`,
        text: `Private fact ${uniqueSecret}`,
        provenanceClass: "owner_direct",
      });
      await memory.addOwnerRule(`Owner rule secret ${ruleCanary}`, {
        actor: "human_owner",
        ownerConfirmed: true,
      });
      await memory.addGraphEdge({
        sourceEntity: `src_${edgeCanary}`,
        relation: `rel_${edgeCanary}`,
        targetEntity: `dst_${edgeCanary}`,
        provenanceClass: "owner_direct",
      });

      const factRow = store.one<{
        subject: string;
        field: string;
        value: string;
        text: string;
      }>("SELECT subject, field, value, text FROM memory_facts LIMIT 1");
      expect(factRow).toBeDefined();
      expect(enc.isSealedField(factRow?.subject ?? "")).toBe(true);
      expect(enc.isSealedField(factRow?.field ?? "")).toBe(true);
      expect(enc.isSealedField(factRow?.value ?? "")).toBe(true);
      expect(enc.isSealedField(factRow?.text ?? "")).toBe(true);

      const ruleRow = store.one<{ text: string }>("SELECT text FROM owner_rules LIMIT 1");
      expect(ruleRow).toBeDefined();
      expect(enc.isSealedField(ruleRow?.text ?? "")).toBe(true);

      const edgeRow = store.one<{
        source_entity: string;
        relation: string;
        target_entity: string;
      }>("SELECT source_entity, relation, target_entity FROM memory_edges LIMIT 1");
      expect(edgeRow).toBeDefined();
      expect(enc.isSealedField(edgeRow?.source_entity ?? "")).toBe(true);
      expect(enc.isSealedField(edgeRow?.relation ?? "")).toBe(true);
      expect(enc.isSealedField(edgeRow?.target_entity ?? "")).toBe(true);

      store.settle();
    } finally {
      store.close();
    }

    expect(existsSync(memPath)).toBe(false);
    const encMemPath = join(env.dataDir, "memory.enc");
    expect(existsSync(encMemPath)).toBe(true);
    await assertFileMode(encMemPath, 0o600);
    await assertFileMode(dbPath, 0o600);

    const rawDb = await readFile(dbPath);
    const rawEnc = await readFile(encMemPath);
    for (const needle of [uniqueSecret, ruleCanary, edgeCanary]) {
      const canaryBytes = Buffer.from(needle, "utf8");
      expect(rawDb.includes(canaryBytes)).toBe(false);
      expect(rawEnc.includes(canaryBytes)).toBe(false);
    }

    // Reopen and verify full decryption across facts, owner_rules, and memory_edges
    const enc2 = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    const store2 = new HerStore(dbPath, { encryptedStore: enc2 });
    try {
      const memory2 = new MemoryStore(memPath, store2, { encryptedStore: enc2 });
      await memory2.load();
      const loaded = memory2.all();
      expect(loaded).toHaveLength(1);
      expect(loaded[0]?.text).toContain(uniqueSecret);
      expect(memory2.ownerRules().some((r) => r.text.includes(ruleCanary))).toBe(true);
      expect(
        memory2
          .getEdges()
          .some(
            (e) =>
              e.sourceEntity.includes(edgeCanary) &&
              e.relation.includes(edgeCanary) &&
              e.targetEntity.includes(edgeCanary),
          ),
      ).toBe(true);
    } finally {
      store2.close();
    }
  });

  // F10-T1-03
  it("[Tier 1][F10] ConversationArchive encrypts turns at rest in both SQLite-backed and standalone conversations.enc modes", async () => {
    const env = await makeIsolatedEnv("f10-t1-03");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    const embedder = makeStubEmbedder();

    const dbTurnSecret = `SQL_TURN_${randomUUID()}`;
    const dbPath = join(env.dataDir, "her.db");
    const store = new HerStore(dbPath, { encryptedStore: enc });
    try {
      const arcSql = new ConversationArchive(
        join(env.dataDir, "conversations.jsonl"),
        embedder,
        100,
        store,
        { encryptedStore: enc },
      );
      await arcSql.load();
      await arcSql.add({
        at: "2026-12-01T12:00:00.000Z",
        said: `Question about kryptonite ${dbTurnSecret}`,
        reply: `Answer about reactor ${dbTurnSecret}`,
        outside: false,
      });

      const rawTurn = store.one<{ said: string; reply: string }>(
        "SELECT said, reply FROM turns ORDER BY id DESC LIMIT 1",
      );
      expect(rawTurn).toBeDefined();
      expect(enc.isSealedField(rawTurn?.said ?? "")).toBe(true);
      expect(enc.isSealedField(rawTurn?.reply ?? "")).toBe(true);
      expect(arcSql.latest(1)[0]?.said).toContain(dbTurnSecret);

      const hits = await arcSql.search("kryptonite reactor", 3);
      expect(hits).toHaveLength(1);
      expect(hits[0]?.turn.reply).toContain(dbTurnSecret);
      store.settle();
    } finally {
      store.close();
    }

    const rawDb = await readFile(dbPath);
    expect(rawDb.includes(Buffer.from(dbTurnSecret, "utf8"))).toBe(false);

    // Standalone conversations.enc mode (without HerStore)
    const standaloneSecret = `STANDALONE_TURN_${randomUUID()}`;
    const standaloneJsonl = join(env.dataDir, "standalone.jsonl");
    const arcStandalone = new ConversationArchive(standaloneJsonl, embedder, 100, undefined, {
      encryptedStore: enc,
    });
    await arcStandalone.load();
    await arcStandalone.add({
      at: "2026-12-01T12:05:00.000Z",
      said: `Standalone prompt ${standaloneSecret}`,
      reply: `Standalone reply ${standaloneSecret}`,
      outside: false,
    });
    expect(existsSync(standaloneJsonl)).toBe(false);
    const standaloneEncPath = join(env.dataDir, "standalone.enc");
    expect(existsSync(standaloneEncPath)).toBe(true);
    await assertFileMode(standaloneEncPath, 0o600);
    const rawStandalone = await readFile(standaloneEncPath);
    expect(rawStandalone.includes(Buffer.from(standaloneSecret, "utf8"))).toBe(false);

    const arcReloaded = new ConversationArchive(standaloneJsonl, embedder, 100, undefined, {
      encryptedStore: enc,
    });
    await arcReloaded.load();
    expect(arcReloaded.latest(1)[0]?.reply).toContain(standaloneSecret);
  });

  // F10-T1-04
  it("[Tier 1][F10] AstraDaemon constructs and wires EncryptedStore to HerStore, MemoryStore, and ConversationArchive", async () => {
    const env = await makeIsolatedEnv("f10-t1-04");
    const memSecret = `DAEMON_MEM_${randomUUID()}`;
    const turnSecret = `DAEMON_TURN_${randomUUID()}`;

    await env.scopedProcessEnv(async () => {
      await withOfflineHfEnv(async () => {
        const daemon = new AstraDaemon({
          dataDirOverride: env.dataDir,
          socketPath: env.daemonSocketPath,
          tokenFile: env.daemonTokenPath,
          skipBackgroundTimers: true,
        });
        await daemon.start();
        try {
          const store = daemon.getStore();
          const memory = daemon.getMemoryStore();
          const archive = daemon.getArchive();

          expect(store).not.toBeNull();
          expect(memory).not.toBeNull();
          expect(archive).not.toBeNull();

          expect(store?.getEncryptedStore()).not.toBeNull();
          expect(memory?.getEncryptedStore()).not.toBeNull();

          await memory?.save({
            kind: "fact",
            text: `Daemon encrypted memory ${memSecret}`,
            provenanceClass: "owner_direct",
          });
          await archive?.add({
            at: "2026-12-01T14:00:00.000Z",
            said: `Daemon turn prompt ${turnSecret}`,
            reply: `Daemon turn answer ${turnSecret}`,
            outside: false,
          });
          store?.settle();
        } finally {
          await daemon.stop();
        }
      });
    });

    expect(existsSync(join(env.dataDir, "memory.enc"))).toBe(true);
    expect(existsSync(join(env.dataDir, "memory.json"))).toBe(false);
    expect(existsSync(join(env.dataDir, ".memory.key"))).toBe(false);
    const daemonFiles = await readdir(env.dataDir);
    expect(daemonFiles.some((name) => name.endsWith(".key"))).toBe(false);

    for (const fileName of ["her.db", "her.db-wal", "her.db-shm", "memory.enc"]) {
      const fullPath = join(env.dataDir, fileName);
      if (!existsSync(fullPath)) continue;
      const bytes = await readFile(fullPath);
      expect(bytes.includes(Buffer.from(memSecret, "utf8"))).toBe(false);
      expect(bytes.includes(Buffer.from(turnSecret, "utf8"))).toBe(false);
    }
  });

  // F10-T1-05
  it("[Tier 1][F10] EncryptedStore.rotateKey re-seals encrypted files, SQLite columns, and FTS5 blindToken indexes while invalidating the previous key", async () => {
    const env = await makeIsolatedEnv("f10-t1-05");
    const oldPass = "rotate-passphrase-v1-alpha";
    const newPass = "rotate-passphrase-v2-beta";
    const embedder = makeStubEmbedder();
    const secretMarker = `ROTATE_${randomUUID()}`;

    const enc = new EncryptedStore({ dataDir: env.dataDir, passphrase: oldPass });
    await enc.writeEncrypted("extra-vault.enc", `extra_${secretMarker}`);

    const dbPath = join(env.dataDir, "her.db");
    const store = new HerStore(dbPath, { encryptedStore: enc });
    try {
      expect(LAYOUT_VERSION).toBe(5);
      const memory = new MemoryStore(join(env.dataDir, "memory.json"), store, {
        encryptedStore: enc,
      });
      await memory.load();
      await memory.save({
        kind: "fact",
        subject: "nebula",
        field: "cipher",
        value: `val_${secretMarker}`,
        text: `Nebula rotate test ${secretMarker}`,
        provenanceClass: "owner_direct",
      });

      const archive = new ConversationArchive(
        join(env.dataDir, "conversations.jsonl"),
        embedder,
        100,
        store,
        { encryptedStore: enc },
      );
      await archive.load();
      await archive.add({
        at: "2026-12-01T15:00:00.000Z",
        said: `Nebula rotate question ${secretMarker}`,
        reply: `Nebula rotate answer ${secretMarker}`,
        outside: false,
      });

      const episodic = new EpisodicGraph(store);
      const epId = episodic.recordEpisode({
        kind: "proactive_alert",
        contextBucket: "evening:desk:notes",
        activeApp: "notes",
        mode: "coding",
        summary: `Episode rotate ${secretMarker}`,
        context: {
          windowTitle: `Window ${secretMarker}`,
          fileUri: `/tmp/${secretMarker}.md`,
        },
      });
      expect(epId).toBeGreaterThan(0);

      const rotated = await enc.rotateKey(newPass, { store });
      expect(rotated.rotatedFiles).toBeGreaterThanOrEqual(2);
      expect(rotated.rotatedStores).toBeGreaterThanOrEqual(1);

      // Previous passphrase must fail on re-sealed files
      const stale = new EncryptedStore({ dataDir: env.dataDir, passphrase: oldPass });
      await expect(stale.readEncrypted("memory.enc")).rejects.toThrow();
      await expect(stale.readEncrypted("extra-vault.enc")).rejects.toThrow();

      // New passphrase decrypts all files, SQLite columns, and blind-index FTS5 queries
      const fresh = new EncryptedStore({ dataDir: env.dataDir, passphrase: newPass });
      expect((await fresh.readEncrypted("extra-vault.enc")).toString("utf8")).toBe(
        `extra_${secretMarker}`,
      );

      const recall = new Recall(memory, embedder, store);
      const recalled = await recall.hybridSearch("nebula rotate", { allowLexicalFallback: true });
      expect(recalled.abstained).toBe(false);
      expect(recalled.results.some((r) => r.memory.text.includes(secretMarker))).toBe(true);

      const arcHits = await archive.search("nebula rotate", 3);
      expect(arcHits.some((h) => h.turn.reply.includes(secretMarker))).toBe(true);

      const ep = episodic.getEpisode(epId);
      expect(ep?.summary).toContain(secretMarker);
      expect(ep?.context?.windowTitle).toContain(secretMarker);
    } finally {
      store.close();
    }
  });

  // F10-T2-01
  it("[Tier 2][F10] zero sibling .memory.key file is created next to data in keyring mode or during AstraDaemon boot and memory write", async () => {
    const env = await makeIsolatedEnv("f10-t2-01-ring");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    expect(enc.secretBackendResolution.backend).toBe("os-keyring");
    expect(enc.secretBackendResolution.degraded).toBe(false);
    await enc.writeEncrypted("state.enc", "keyring-only-payload");
    expect(existsSync(join(env.dataDir, ".memory.key"))).toBe(false);
    const ringDirFiles = await readdir(env.dataDir);
    expect(ringDirFiles.some((name) => name.endsWith(".key"))).toBe(false);
    expect(ring.getSetCalls()).toBe(1);

    // Real AstraDaemon boot + memory write must also never create sibling .memory.key
    const daemonEnv = await makeIsolatedEnv("f10-t2-01-daemon");
    await daemonEnv.scopedProcessEnv(async () => {
      await withOfflineHfEnv(async () => {
        const daemon = new AstraDaemon({
          dataDirOverride: daemonEnv.dataDir,
          socketPath: daemonEnv.daemonSocketPath,
          tokenFile: daemonEnv.daemonTokenPath,
          skipBackgroundTimers: true,
        });
        await daemon.start();
        try {
          expect(daemon.getStore()?.getEncryptedStore()).not.toBeNull();
          expect(daemon.getMemoryStore()?.getEncryptedStore()).not.toBeNull();
          await daemon.getMemoryStore()?.save({
            kind: "fact",
            text: "No sibling key file fact",
            provenanceClass: "owner_direct",
          });
        } finally {
          await daemon.stop();
        }
      });
    });

    expect(existsSync(join(daemonEnv.dataDir, ".memory.key"))).toBe(false);
    const daemonDirFiles = await readdir(daemonEnv.dataDir);
    expect(daemonDirFiles.some((name) => name.endsWith(".key"))).toBe(false);
    expect(existsSync(join(daemonEnv.dataDir, "memory.enc"))).toBe(true);
  });

  // F10-T2-02
  it("[Tier 2][F10] locked or missing keyring with existing ciphertext fails closed without generating a new key or calling setSecret", async () => {
    const env = await makeIsolatedEnv("f10-t2-02");
    const ringA = makeMemoryKeyring();
    const encA = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ringA.keyring,
    });
    const embedder = makeStubEmbedder();
    const arcJsonl = join(env.dataDir, "conversations.jsonl");

    const storeA = new HerStore(join(env.dataDir, "her.db"), { encryptedStore: encA });
    try {
      const memA = new MemoryStore(join(env.dataDir, "memory.json"), storeA, {
        encryptedStore: encA,
      });
      await memA.load();
      await memA.save({
        kind: "fact",
        text: "Existing ciphertext secret",
        provenanceClass: "owner_direct",
      });
    } finally {
      storeA.close();
    }

    const arcA = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: encA,
    });
    await arcA.load();
    await arcA.add({
      at: "2026-12-01T15:30:00.000Z",
      said: "Owner turn before keyring lock",
      reply: "Owner reply preserved across lock",
      outside: false,
    });

    const convEncPath = join(env.dataDir, "conversations.enc");
    expect(existsSync(join(env.dataDir, "memory.enc"))).toBe(true);
    expect(existsSync(convEncPath)).toBe(true);
    expect(existsSync(join(env.dataDir, ".memory.key"))).toBe(false);
    const preConvHash = sha256Buf(await readFile(convEncPath));

    // Simulate locked / missing OS keyring on a directory that already contains ciphertext
    const lockedRing = makeMemoryKeyring();
    const encLocked = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: lockedRing.keyring,
    });

    await expect(encLocked.readEncrypted("memory.enc")).rejects.toThrow();
    const memLocked = new MemoryStore(join(env.dataDir, "memory.json"), undefined, {
      encryptedStore: encLocked,
    });
    await expect(memLocked.load()).rejects.toThrow();

    const arcLocked = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: encLocked,
    });
    await expect(arcLocked.load()).rejects.toThrow();

    expect(() => encLocked.seal("should-not-generate-new-key")).toThrow();

    expect(lockedRing.getSetCalls()).toBe(0);
    expect(existsSync(join(env.dataDir, ".memory.key"))).toBe(false);
    expect(sha256Buf(await readFile(convEncPath))).toBe(preConvHash);

    // Original owner key must still read the preserved conversations.enc intact
    const arcOwnerReloaded = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: encA,
    });
    await arcOwnerReloaded.load();
    expect(arcOwnerReloaded.latest(5).some((t) => t.reply === "Owner reply preserved across lock")).toBe(
      true,
    );
  });

  // F10-T2-03
  it("[Tier 2][F10] tampered GCM tag, flipped IV or ciphertext, truncated envelope, context mismatch, and symlink or traversal targets throw cleanly", async () => {
    const env = await makeIsolatedEnv("f10-t2-03");
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      passphrase: "adversarial-tamper-passphrase",
    });

    const envelope = enc.seal("sensitive-integrity-payload", "ctx:alpha");

    // 1. Tampered GCM auth tag
    const tagBuf = Buffer.from(envelope.tag, "base64");
    tagBuf[0] = (tagBuf[0] ?? 0) ^ 0xff;
    expect(() =>
      enc.unseal({ ...envelope, tag: tagBuf.toString("base64") }, "ctx:alpha"),
    ).toThrow();

    // 2. Flipped IV byte
    const ivBuf = Buffer.from(envelope.iv, "base64");
    ivBuf[0] = (ivBuf[0] ?? 0) ^ 0x01;
    expect(() => enc.unseal({ ...envelope, iv: ivBuf.toString("base64") }, "ctx:alpha")).toThrow();

    // 3. Flipped ciphertext byte
    const ctBuf = Buffer.from(envelope.ciphertext, "base64");
    ctBuf[0] = (ctBuf[0] ?? 0) ^ 0x80;
    expect(() =>
      enc.unseal({ ...envelope, ciphertext: ctBuf.toString("base64") }, "ctx:alpha"),
    ).toThrow();

    // 4. Truncated / malformed envelopes
    expect(() => enc.unseal('{"version":1,"alg":"aes-256-gcm"}')).toThrow();
    expect(() => enc.unseal("{not-json")).toThrow();
    expect(() => enc.unseal({ ...envelope, iv: Buffer.from("short").toString("base64") })).toThrow();

    // 5. Context mismatch & invalid field token
    expect(() => enc.unseal(envelope, "ctx:beta")).toThrow(/context mismatch/i);
    expect(() => enc.unsealField("plain-unsealed-string", "ctx:alpha")).toThrow();

    // 6. Traversal & symlink rejections
    await enc.writeEncrypted("good.enc", "valid");
    await expect(enc.writeEncrypted("../escape.enc", "bad")).rejects.toThrow();
    await expect(enc.writeEncrypted("/tmp/abs.enc", "bad")).rejects.toThrow();
    await expect(enc.writeEncrypted("nested/file.enc", "bad")).rejects.toThrow();
    await expect(enc.readEncrypted("../escape.enc")).rejects.toThrow();

    await symlink(join(env.dataDir, "good.enc"), join(env.dataDir, "sym.enc"));
    await expect(enc.readEncrypted("sym.enc")).rejects.toThrow(/symlink/i);
    await expect(enc.writeEncrypted("sym.enc", "overwrite")).rejects.toThrow(/symlink/i);

    const files = await readdir(env.dataDir);
    expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  // F10-T2-04
  it("[Tier 2][F10] wrong passphrase and empty passphrase are rejected across EncryptedStore, readEncrypted, MemoryStore.load, ConversationArchive.load, and unsealField", async () => {
    const env = await makeIsolatedEnv("f10-t2-04");
    expect(() => new EncryptedStore({ dataDir: env.dataDir, passphrase: "" })).toThrow(/empty/i);
    expect(() => new EncryptedStore({ dataDir: env.dataDir, key: randomBytes(16) })).toThrow(
      /32 bytes/i,
    );

    const embedder = makeStubEmbedder();
    const arcJsonl = join(env.dataDir, "conversations.jsonl");
    const ownerEnc = new EncryptedStore({
      dataDir: env.dataDir,
      passphrase: "correct-horse-battery-staple",
    });
    const mem = new MemoryStore(join(env.dataDir, "memory.json"), undefined, {
      encryptedStore: ownerEnc,
    });
    await mem.load();
    await mem.save({
      kind: "fact",
      text: "Protected by owner passphrase",
      provenanceClass: "owner_direct",
    });
    const ownerArc = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: ownerEnc,
    });
    await ownerArc.load();
    await ownerArc.add({
      at: "2026-12-01T15:45:00.000Z",
      said: "Owner archive prompt",
      reply: "Owner archive secret reply",
      outside: false,
    });
    const convEncPath = join(env.dataDir, "conversations.enc");
    const preConvHash = sha256Buf(await readFile(convEncPath));

    const sealed = ownerEnc.sealField("column-secret", "turn:said");
    await expect(ownerEnc.rotateKey("")).rejects.toThrow(/empty/i);

    const wrongPassEnc = new EncryptedStore({
      dataDir: env.dataDir,
      passphrase: "wrong-passphrase-attempt",
    });
    await expect(wrongPassEnc.readEncrypted("memory.enc")).rejects.toThrow();
    const wrongMem = new MemoryStore(join(env.dataDir, "memory.json"), undefined, {
      encryptedStore: wrongPassEnc,
    });
    await expect(wrongMem.load()).rejects.toThrow();
    const wrongArc = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: wrongPassEnc,
    });
    await expect(wrongArc.load()).rejects.toThrow();
    expect(() => wrongPassEnc.unsealField(sealed, "turn:said")).toThrow();

    const wrongKeyEnc = new EncryptedStore({
      dataDir: env.dataDir,
      key: randomBytes(32),
    });
    await expect(wrongKeyEnc.readEncrypted("memory.enc")).rejects.toThrow();
    const wrongKeyArc = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: wrongKeyEnc,
    });
    await expect(wrongKeyArc.load()).rejects.toThrow();
    expect(() => wrongKeyEnc.unsealField(sealed, "turn:said")).toThrow();

    // Wrong passphrase / wrong key attempts must never overwrite conversations.enc
    expect(sha256Buf(await readFile(convEncPath))).toBe(preConvHash);

    const ownerArcReloaded = new ConversationArchive(arcJsonl, embedder, 100, undefined, {
      encryptedStore: ownerEnc,
    });
    await ownerArcReloaded.load();
    expect(ownerArcReloaded.count).toBe(1);
    expect(ownerArcReloaded.latest(5)[0]?.reply).toBe("Owner archive secret reply");
  });

  // F10-T2-05
  it("[Tier 2][F10] blind-index FTS5 search matches encrypted MemoryStore and ConversationArchive records without storing plaintext tokens in memory_words or turn_words", async () => {
    const env = await makeIsolatedEnv("f10-t2-05");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    const embedder = makeStubEmbedder();
    const dbPath = join(env.dataDir, "her.db");
    const store = new HerStore(dbPath, { encryptedStore: enc });

    try {
      const memory = new MemoryStore(join(env.dataDir, "memory.json"), store, {
        encryptedStore: enc,
      });
      await memory.load();
      await memory.save({
        kind: "fact",
        text: "Xylophone calibration sits at meridian checkpoint",
        provenanceClass: "owner_direct",
      });

      const archive = new ConversationArchive(
        join(env.dataDir, "conversations.jsonl"),
        embedder,
        100,
        store,
        { encryptedStore: enc },
      );
      await archive.load();
      await archive.add({
        at: "2026-12-01T16:00:00.000Z",
        said: "Check kryptonite shielding status",
        reply: "Reactor kryptonite shielding nominal",
        outside: false,
      });

      const memWordRows = store.all<{ words: string }>("SELECT words FROM memory_words");
      expect(memWordRows.length).toBeGreaterThan(0);
      for (const row of memWordRows) {
        expect(row.words.toLowerCase()).not.toContain("xylophone");
        expect(row.words.toLowerCase()).not.toContain("meridian");
        for (const tok of row.words.split(/\s+/).filter(Boolean)) {
          expect(tok).toMatch(/^bt_[0-9a-f]{24}$/);
        }
      }

      const turnWordRows = store.all<{ words: string }>("SELECT words FROM turn_words");
      expect(turnWordRows.length).toBeGreaterThan(0);
      for (const row of turnWordRows) {
        expect(row.words.toLowerCase()).not.toContain("kryptonite");
        expect(row.words.toLowerCase()).not.toContain("reactor");
        for (const tok of row.words.split(/\s+/).filter(Boolean)) {
          expect(tok).toMatch(/^bt_[0-9a-f]{24}$/);
        }
      }

      // Plaintext trigram FTS table must remain empty when EncryptedStore is active
      const trigramCount = store.one<{ n: number }>("SELECT COUNT(*) AS n FROM memory_trigrams");
      expect(trigramCount?.n ?? 0).toBe(0);

      const recall = new Recall(memory, embedder, store);
      const memHits = await recall.hybridSearch("xylophone meridian", {
        allowLexicalFallback: true,
      });
      expect(memHits.abstained).toBe(false);
      expect(memHits.results[0]?.memory.text).toContain("Xylophone");

      const arcHits = await archive.search("kryptonite reactor", 3);
      expect(arcHits).toHaveLength(1);
      expect(arcHits[0]?.turn.reply).toContain("kryptonite");
    } finally {
      store.close();
    }
  });
});

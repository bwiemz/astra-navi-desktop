import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { env as hfEnv } from "@huggingface/transformers";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLog } from "../../../src/core/actionLog.ts";
import { ConversationArchive } from "../../../src/core/archive.ts";
import type { Embedder } from "../../../src/core/embedder.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../../../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../../../src/core/episodic.ts";
import { MemoryStore } from "../../../src/core/memory.ts";
import { Recall } from "../../../src/core/recall.ts";
import { HerStore, LAYOUT_VERSION, StoreFromTheFuture } from "../../../src/core/store.ts";
import { DaemonIpcClient } from "../../../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../../../src/daemon/runtime.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";

const FIXTURE_DIR = resolve(REPO_ROOT, "tests", "fixtures", "v1.0-profile");
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "utf8");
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
        if (text.toLowerCase().includes("vacuum")) vec[0] = 1;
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

function makeMemoryKeyring(): { keyring: KeyringSecretBackend; secrets: Map<string, Buffer> } {
  const secrets = new Map<string, Buffer>();
  return {
    secrets,
    keyring: {
      getSecret: (keyId: string) => {
        const hit = secrets.get(keyId);
        return hit ? Buffer.from(hit) : null;
      },
      setSecret: (keyId: string, secret: Buffer) => {
        secrets.set(keyId, Buffer.from(secret));
      },
    },
  };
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

async function seedLegacyV4Profile(
  targetDir: string,
  extraCanary?: string,
): Promise<{ dbPath: string; memPath: string }> {
  const fixtureFiles = [
    "her.db",
    "memory.json",
    "config.json",
    "actions.jsonl",
    "missions.json",
    "standing-orders.json",
  ] as const;
  for (const name of fixtureFiles) {
    await copyFile(join(FIXTURE_DIR, name), join(targetDir, name));
  }

  const dbPath = join(targetDir, "her.db");
  const raw = new DatabaseSync(dbPath);
  try {
    const version = Number(raw.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0);
    if (version < 4) {
      raw.exec(`
        ALTER TABLE actions ADD COLUMN seq INTEGER;
        ALTER TABLE actions ADD COLUMN prev_hash TEXT;
        ALTER TABLE actions ADD COLUMN entry_hash TEXT;
        ALTER TABLE actions ADD COLUMN approval_sig TEXT;
        PRAGMA user_version = 4;
      `);
    }
    if (extraCanary) {
      const turnRes = raw
        .prepare("INSERT INTO turns (at, said, reply, outside, vector) VALUES (?, ?, ?, 0, NULL)")
        .run(
          "2026-11-15T10:00:00.000Z",
          `Legacy v4 question about ${extraCanary}`,
          `Legacy v4 reply mentioning ${extraCanary}`,
        );
      raw
        .prepare("INSERT INTO turn_words (rowid, words) VALUES (?, ?)")
        .run(turnRes.lastInsertRowid, `legacy question reply ${extraCanary}`);
      raw
        .prepare(
          "INSERT INTO episodes (at, kind, context_bucket, active_app, mode, summary, action_key) VALUES (?, ?, ?, ?, ?, ?, NULL)",
        )
        .run(
          "2026-11-15T10:05:00.000Z",
          "proactive_alert",
          "morning:desk:notes",
          "notes",
          "coding",
          `Legacy v4 episode ${extraCanary}`,
        );
    }
  } finally {
    raw.close();
  }

  return { dbPath, memPath: join(targetDir, "memory.json") };
}

interface BackupSqliteInfo {
  readonly path: string;
  readonly encrypted: boolean;
  readonly userVersion: number;
  readonly turnCount: number;
}

async function readSqliteBackupInfo(dbPath: string, encrypted: boolean): Promise<BackupSqliteInfo | null> {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const userVersion = Number(ro.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0);
    const turnCount = Number(ro.prepare("SELECT COUNT(*) AS c FROM turns").get()?.["c"] ?? 0);
    return { path: dbPath, encrypted, userVersion, turnCount };
  } finally {
    ro.close();
  }
}

async function findPreMigrationBackupSqliteFiles(
  dataDir: string,
  options?: { enc?: EncryptedStore; tmpDir?: string },
): Promise<BackupSqliteInfo[]> {
  const found: BackupSqliteInfo[] = [];

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (
        depth === 0 &&
        (entry.name === "her.db" || entry.name === "her.db-wal" || entry.name === "her.db-shm")
      ) {
        continue;
      }
      const st = await stat(fullPath);
      if (st.size < SQLITE_HEADER.length) continue;
      const bytes = await readFile(fullPath);

      if (entry.name.startsWith("pre-migration.her-db.") && entry.name.endsWith(".enc")) {
        expect(
          bytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER),
          `Encrypted pre-migration backup ${entry.name} must not expose plaintext SQLite header on disk`,
        ).toBe(false);
        if (!options?.enc) continue;
        const decrypted = options.enc.readEncryptedSync(entry.name);
        if (!decrypted.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) continue;
        const tempDbPath = join(options.tmpDir ?? dataDir, `decrypted-backup-${randomUUID()}.db`);
        await writeFile(tempDbPath, decrypted, { mode: 0o600 });
        try {
          const info = await readSqliteBackupInfo(tempDbPath, true);
          if (info) {
            found.push({ ...info, path: fullPath });
          }
        } finally {
          await rm(tempDbPath, { force: true });
        }
        continue;
      }

      if (!bytes.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)) continue;
      const info = await readSqliteBackupInfo(fullPath, false);
      if (info) {
        found.push(info);
      }
    }
  };

  await walk(dataDir, 0);
  return found;
}

async function scanLiveStoreFilesForBytes(dataDir: string, needle: string): Promise<string[]> {
  const needleBuf = Buffer.from(needle, "utf8");
  const matches: string[] = [];
  const entries = await readdir(dataDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (lower.includes(".bak") || lower.includes(".pre-")) continue;
    const isLiveStoreFile =
      entry.name === "her.db" ||
      entry.name === "her.db-wal" ||
      entry.name === "her.db-shm" ||
      entry.name.endsWith(".json") ||
      entry.name.endsWith(".jsonl") ||
      entry.name.endsWith(".enc");
    if (!isLiveStoreFile) continue;

    const raw = await readFile(join(dataDir, entry.name));
    if (raw.includes(needleBuf)) {
      matches.push(entry.name);
    }
  }
  return matches;
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M2 F11: Safe DB Migrations, VACUUM & Plaintext Canary", () => {
  // F11-T1-01
  it("[Tier 1][F11] creates a pre-migration SQLite backup before upgrading a v4 her.db to v5", async () => {
    const env = await makeIsolatedEnv("f11-t1-01");
    const { dbPath } = await seedLegacyV4Profile(env.dataDir);
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });

    const store = new HerStore(dbPath, { encryptedStore: enc });
    try {
      expect(Number(store.one<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0)).toBe(
        LAYOUT_VERSION,
      );
    } finally {
      store.close();
    }

    const backups = await findPreMigrationBackupSqliteFiles(env.dataDir, {
      enc,
      tmpDir: env.tmpDir,
    });
    expect(backups.length).toBeGreaterThanOrEqual(1);
    expect(backups.some((b) => b.encrypted && b.userVersion === 4 && b.turnCount >= 2)).toBe(true);
  });

  // F11-T1-02
  it("[Tier 1][F11] memory and DB v4-to-v5 migration rewrites legacy plaintext memory.json, turns, turn_words, and episodes into encrypted v5", async () => {
    const env = await makeIsolatedEnv("f11-t1-02");
    const v4Canary = `V4_MIGRATE_${randomUUID()}`;
    const { dbPath, memPath } = await seedLegacyV4Profile(env.dataDir, v4Canary);
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });

    const store = new HerStore(dbPath, { encryptedStore: enc });
    try {
      expect(LAYOUT_VERSION).toBe(6);
      expect(
        Number(store.one<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0),
      ).toBe(6);

      const memory = new MemoryStore(memPath, store, { encryptedStore: enc });
      await memory.load();
      expect(existsSync(join(env.dataDir, "memory.enc"))).toBe(true);
      expect(existsSync(memPath)).toBe(false);
      expect(memory.all().some((m) => m.text.includes("192.168.50.3"))).toBe(true);

      const archive = new ConversationArchive(
        join(env.dataDir, "conversations.jsonl"),
        makeStubEmbedder(),
        4000,
        store,
        { encryptedStore: enc },
      );
      await archive.load();

      const episodic = new EpisodicGraph(store);

      // All turns & episodes must be sealed at rest in SQLite
      const turnRows = store.all<{ said: string; reply: string }>("SELECT said, reply FROM turns");
      expect(turnRows.length).toBeGreaterThanOrEqual(3);
      for (const row of turnRows) {
        expect(enc.isSealedField(row.said)).toBe(true);
        expect(enc.isSealedField(row.reply)).toBe(true);
      }

      const episodeRows = store.all<{ summary: string }>("SELECT summary FROM episodes");
      expect(episodeRows.length).toBeGreaterThanOrEqual(2);
      for (const row of episodeRows) {
        expect(enc.isSealedField(row.summary)).toBe(true);
      }

      const turnWordRows = store.all<{ words: string }>("SELECT words FROM turn_words");
      expect(turnWordRows.length).toBeGreaterThan(0);
      for (const row of turnWordRows) {
        expect(row.words.toLowerCase()).not.toContain("proxmox");
        expect(row.words.toLowerCase()).not.toContain(v4Canary.toLowerCase());
        for (const tok of row.words.split(/\s+/).filter(Boolean)) {
          expect(tok).toMatch(/^bt_[0-9a-f]{24}$/);
        }
      }

      // Decrypted APIs and blind-index search return all migrated records cleanly
      const recentTurns = archive.latest(10);
      expect(recentTurns.some((t) => t.reply.includes("192.168.50.3"))).toBe(true);
      expect(recentTurns.some((t) => t.reply.includes(v4Canary))).toBe(true);

      const searchHits = await archive.search("proxmox", 5);
      expect(searchHits.some((h) => h.turn.reply.includes("192.168.50.3"))).toBe(true);

      const recentEpisodes = episodic.listRecent(10);
      expect(recentEpisodes.some((e) => e.summary === "v1.0 disk threshold alert")).toBe(true);
      expect(recentEpisodes.some((e) => e.summary.includes(v4Canary))).toBe(true);

      store.settle();
    } finally {
      store.close();
    }

    // Legacy fixture plaintext and v4 canary bytes must be completely scrubbed from live store files
    expect(await scanLiveStoreFilesForBytes(env.dataDir, "192.168.50.3")).toEqual([]);
    expect(await scanLiveStoreFilesForBytes(env.dataDir, "proxmox")).toEqual([]);
    expect(await scanLiveStoreFilesForBytes(env.dataDir, v4Canary)).toEqual([]);
    // So is when the legacy turn and episode happened and what kind the episode was: the
    // older layout kept those in plain columns, layout 6 seals them with the row.
    expect(await scanLiveStoreFilesForBytes(env.dataDir, "2026-11-15T10:00:00.000Z")).toEqual([]);
    expect(await scanLiveStoreFilesForBytes(env.dataDir, "2026-11-15T10:05:00.000Z")).toEqual([]);
    expect(await scanLiveStoreFilesForBytes(env.dataDir, "proactive_alert")).toEqual([]);
  });

  // F11-T1-03
  it("[Tier 1][F11] VACUUM scrubs deleted and rewritten legacy plaintext pages from her.db, her.db-wal, and her.db-shm during v4-to-v5 migration", async () => {
    const env = await makeIsolatedEnv("f11-t1-03");
    const vacuumCanary = `V4_VACUUM_CANARY_${randomUUID()}`;
    const { dbPath } = await seedLegacyV4Profile(env.dataDir, vacuumCanary);

    // Also add and delete a large v4 row so SQLite freelist pages contain the canary
    const preDb = new DatabaseSync(dbPath);
    try {
      const padded = `${vacuumCanary}_${"Z".repeat(2048)}`;
      preDb
        .prepare("INSERT INTO turns (at, said, reply, outside, vector) VALUES (?, ?, ?, 0, NULL)")
        .run("2026-11-16T08:00:00.000Z", padded, padded);
      preDb.prepare("DELETE FROM turns WHERE at = ?").run("2026-11-16T08:00:00.000Z");
    } finally {
      preDb.close();
    }

    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    const store = new HerStore(dbPath, { encryptedStore: enc });
    store.close();

    const hits = await scanLiveStoreFilesForBytes(env.dataDir, vacuumCanary);
    expect(hits).toEqual([]);
  });

  // F11-T1-04
  it("[Tier 1][F11] permanent plaintext canary test via AstraDaemon finds zero canary bytes across her.db, WAL, SHM, JSON, and enc files", async () => {
    const env = await makeIsolatedEnv("f11-t1-04");
    const memCanary = `CANARY_MEM_${randomUUID()}`;
    const turnCanary = `CANARY_TURN_${randomUUID()}`;
    const ruleCanary = `CANARY_RULE_${randomUUID()}`;
    const edgeCanary = `canary_edge_${randomUUID().toLowerCase()}`;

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
          expect(daemon.getStore()?.getEncryptedStore()).not.toBeNull();
          expect(daemon.getMemoryStore()?.getEncryptedStore()).not.toBeNull();

          await daemon.getMemoryStore()?.save({
            kind: "fact",
            text: `Canary secret note ${memCanary}`,
            provenanceClass: "owner_direct",
          });
          await daemon.getMemoryStore()?.addOwnerRule(`Canary rule ${ruleCanary}`, {
            actor: "human_owner",
            ownerConfirmed: true,
          });
          await daemon.getMemoryStore()?.addGraphEdge({
            sourceEntity: `src_${edgeCanary}`,
            relation: `rel_${edgeCanary}`,
            targetEntity: `dst_${edgeCanary}`,
            provenanceClass: "owner_direct",
          });
          await daemon.getArchive()?.add({
            at: "2026-12-01T18:00:00.000Z",
            said: `Canary question ${turnCanary}`,
            reply: `Canary answer ${turnCanary}`,
            outside: false,
          });
          daemon.getStore()?.settle();

          const client = new DaemonIpcClient({
            socketPath: env.daemonSocketPath,
            tokenFile: env.daemonTokenPath,
          });
          try {
            const searchRes = await client.call<{
              results: { id: string; text: string }[];
            }>("memory.search", { query: memCanary, patienceMs: 50 });
            expect(searchRes.results.some((r) => r.text.includes(memCanary))).toBe(true);
          } finally {
            await client.close();
          }

          expect(
            daemon
              .getMemoryStore()
              ?.ownerRules()
              .some((r) => r.text.includes(ruleCanary)),
          ).toBe(true);
          expect(
            daemon
              .getMemoryStore()
              ?.getEdges()
              .some((e) => e.sourceEntity.includes(edgeCanary)),
          ).toBe(true);
          expect(daemon.getArchive()?.latest(5).some((t) => t.reply.includes(turnCanary))).toBe(
            true,
          );
        } finally {
          await daemon.stop();
        }
      });
    });

    expect(await scanLiveStoreFilesForBytes(env.dataDir, memCanary)).toEqual([]);
    expect(await scanLiveStoreFilesForBytes(env.dataDir, turnCanary)).toEqual([]);
    expect(await scanLiveStoreFilesForBytes(env.dataDir, ruleCanary)).toEqual([]);
    expect(await scanLiveStoreFilesForBytes(env.dataDir, edgeCanary)).toEqual([]);
  });

  // F11-T1-05
  it("[Tier 1][F11] HerStore.vacuum and settle preserve LAYOUT_VERSION 5, intact ActionLog hash chain, and Recall results across reopen", async () => {
    const env = await makeIsolatedEnv("f11-t1-05");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    const dbPath = join(env.dataDir, "her.db");
    const memPath = join(env.dataDir, "memory.json");
    const actionsPath = join(env.dataDir, "actions.jsonl");
    const embedder = makeStubEmbedder();
    const token = `vacuumtoken_${randomUUID().slice(0, 8)}`;

    const store = new HerStore(dbPath, { encryptedStore: enc });
    try {
      const mem = new MemoryStore(memPath, store, { encryptedStore: enc });
      await mem.load();
      await mem.save({
        kind: "fact",
        text: `Vacuum persistence check ${token}`,
        provenanceClass: "owner_direct",
      });

      const log = new ActionLog(actionsPath, 3000, store);
      await log.load();
      log.add({
        at: "2026-12-01T19:00:00.000Z",
        tool: "read_file",
        detail: "notes/alpha.md",
        outcome: "done",
        asked: false,
        by: "her",
      });
      log.add({
        at: "2026-12-01T19:01:00.000Z",
        tool: "run_command",
        detail: "git status",
        outcome: "done",
        asked: false,
        by: "her",
      });

      store.settle();
      store.vacuum();
    } finally {
      store.close();
    }

    const store2 = new HerStore(dbPath, { encryptedStore: enc });
    try {
      expect(
        Number(store2.one<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0),
      ).toBe(6);
      const mem2 = new MemoryStore(memPath, store2, { encryptedStore: enc });
      await mem2.load();
      const log2 = new ActionLog(actionsPath, 3000, store2);
      await log2.load();
      expect(log2.verifyChain()).toEqual({
        ok: true,
        checked: 2,
        firstBrokenIndex: null,
        reason: null,
      });

      const recall2 = new Recall(mem2, embedder, store2);
      const found = await recall2.hybridSearch(`vacuum ${token}`, { allowLexicalFallback: true });
      expect(found.abstained).toBe(false);
      expect(found.results[0]?.memory.text).toContain(token);
    } finally {
      store2.close();
    }
  });

  // F11-T2-01
  it("[Tier 2][F11] failed v4-to-v5 migration preserves pre-migration backup and rolls back her.db cleanly to user_version 4", async () => {
    const env = await makeIsolatedEnv("f11-t2-01");
    const { dbPath } = await seedLegacyV4Profile(env.dataDir);

    // Inject conflicting v5 column on episodes while keeping user_version = 4 so step 5 fails inside transaction after backup
    const raw = new DatabaseSync(dbPath);
    try {
      raw.exec("ALTER TABLE episodes ADD COLUMN source_turn_id TEXT;");
      raw.exec("PRAGMA user_version = 4;");
    } finally {
      raw.close();
    }

    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });

    expect(() => new HerStore(dbPath, { encryptedStore: enc })).toThrow();

    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(Number(verify.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0)).toBe(4);
      expect(verify.prepare("SELECT COUNT(*) AS c FROM turns").get()?.["c"]).toBe(2);
      expect(verify.prepare("SELECT COUNT(*) AS c FROM episodes").get()?.["c"]).toBe(1);
    } finally {
      verify.close();
    }

    const backups = await findPreMigrationBackupSqliteFiles(env.dataDir, {
      enc,
      tmpDir: env.tmpDir,
    });
    expect(backups.length).toBeGreaterThanOrEqual(1);
    expect(backups.some((b) => b.encrypted && b.userVersion === 4 && b.turnCount >= 2)).toBe(true);
  });

  // F11-T2-02
  it("[Tier 2][F11] reopening and re-running load on an already-migrated encrypted v5 dataDir is idempotent", async () => {
    const env = await makeIsolatedEnv("f11-t2-02");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    const dbPath = join(env.dataDir, "her.db");
    const memPath = join(env.dataDir, "memory.json");
    const arcPath = join(env.dataDir, "conversations.jsonl");
    const embedder = makeStubEmbedder();
    const marker = `IDEMP_${randomUUID()}`;

    const s1 = new HerStore(dbPath, { encryptedStore: enc });
    try {
      const m1 = new MemoryStore(memPath, s1, { encryptedStore: enc });
      await m1.load();
      await m1.save({ kind: "fact", text: `Idempotent fact ${marker}`, provenanceClass: "owner_direct" });
      const a1 = new ConversationArchive(arcPath, embedder, 100, s1, { encryptedStore: enc });
      await a1.load();
      await a1.add({
        at: "2026-12-01T20:00:00.000Z",
        said: `Idempotent said ${marker}`,
        reply: `Idempotent reply ${marker}`,
        outside: false,
      });
      const ep1 = new EpisodicGraph(s1);
      ep1.recordEpisode({
        kind: "proactive_alert",
        contextBucket: "night:desk:test",
        activeApp: "test",
        mode: "coding",
        summary: `Idempotent episode ${marker}`,
      });
    } finally {
      s1.close();
    }

    // Reopen twice and confirm identical row counts & decrypted content
    for (let pass = 0; pass < 2; pass += 1) {
      const sNext = new HerStore(dbPath, { encryptedStore: enc });
      try {
        expect(
          Number(sNext.one<{ user_version: number }>("PRAGMA user_version")?.user_version ?? 0),
        ).toBe(6);
        const mNext = new MemoryStore(memPath, sNext, { encryptedStore: enc });
        await mNext.load();
        const aNext = new ConversationArchive(arcPath, embedder, 100, sNext, {
          encryptedStore: enc,
        });
        await aNext.load();
        const epNext = new EpisodicGraph(sNext);

        expect(mNext.all()).toHaveLength(1);
        expect(mNext.all()[0]?.text).toContain(marker);
        expect(aNext.count).toBe(1);
        expect(aNext.latest(5)[0]?.reply).toContain(marker);
        expect(epNext.listRecent(10)).toHaveLength(1);
        expect(epNext.listRecent(10)[0]?.summary).toContain(marker);
        expect(sNext.one<{ c: number }>("SELECT COUNT(*) AS c FROM memory_facts")?.c).toBe(1);
        expect(sNext.one<{ c: number }>("SELECT COUNT(*) AS c FROM turns")?.c).toBe(1);
      } finally {
        sNext.close();
      }
    }
  });

  // F11-T2-03
  it("[Tier 2][F11] active WAL-mode canary check finds zero plaintext matches in her.db, her.db-wal, and her.db-shm while store remains open", async () => {
    const env = await makeIsolatedEnv("f11-t2-03");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    const walCanary = `WAL_ACTIVE_CANARY_${randomUUID()}`;
    const ruleWalCanary = `WAL_RULE_CANARY_${randomUUID()}`;
    const edgeWalCanary = `wal_edge_canary_${randomUUID().toLowerCase()}`;
    const dbPath = join(env.dataDir, "her.db");
    const walPath = join(env.dataDir, "her.db-wal");
    const store = new HerStore(dbPath, { encryptedStore: enc });

    try {
      const journal = store.one<{ journal_mode: string }>("PRAGMA journal_mode")?.journal_mode;
      expect(journal?.toLowerCase()).toBe("wal");

      const memory = new MemoryStore(join(env.dataDir, "memory.json"), store, {
        encryptedStore: enc,
      });
      await memory.load();
      await memory.save({
        kind: "fact",
        text: `Active WAL fact ${walCanary}`,
        provenanceClass: "owner_direct",
      });
      await memory.addOwnerRule(`Active WAL rule ${ruleWalCanary}`, {
        actor: "human_owner",
        ownerConfirmed: true,
      });
      await memory.addGraphEdge({
        sourceEntity: `src_${edgeWalCanary}`,
        relation: `rel_${edgeWalCanary}`,
        targetEntity: `dst_${edgeWalCanary}`,
        provenanceClass: "owner_direct",
      });

      const archive = new ConversationArchive(
        join(env.dataDir, "conversations.jsonl"),
        makeStubEmbedder(),
        100,
        store,
        { encryptedStore: enc },
      );
      await archive.load();
      await archive.add({
        at: "2026-12-01T21:00:00.000Z",
        said: `WAL said ${walCanary}`,
        reply: `WAL reply ${walCanary}`,
        outside: false,
      });

      const episodic = new EpisodicGraph(store);
      episodic.recordEpisode({
        kind: "proactive_alert",
        contextBucket: "wal:test:app",
        activeApp: "app",
        mode: "coding",
        summary: `WAL episode ${walCanary}`,
      });

      // Verify her.db-wal actually contains uncheckpointed pages before scanning
      expect(existsSync(walPath)).toBe(true);
      expect(statSync(walPath).size).toBeGreaterThan(0);

      // Scan live WAL, SHM, DB, and enc files WHILE HerStore is still open in WAL mode
      expect(await scanLiveStoreFilesForBytes(env.dataDir, walCanary)).toEqual([]);
      expect(await scanLiveStoreFilesForBytes(env.dataDir, ruleWalCanary)).toEqual([]);
      expect(await scanLiveStoreFilesForBytes(env.dataDir, edgeWalCanary)).toEqual([]);
    } finally {
      store.close();
    }
  });

  // F11-T2-04
  it("[Tier 2][F11] forgotten memory and removed archive turn canary are completely purged from her.db, WAL, SHM, and memory.enc after VACUUM", async () => {
    const env = await makeIsolatedEnv("f11-t2-04");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });
    const forgetCanary = `FORGET_CANARY_${randomUUID()}`;
    const dbPath = join(env.dataDir, "her.db");
    const store = new HerStore(dbPath, { encryptedStore: enc });

    try {
      const memory = new MemoryStore(join(env.dataDir, "memory.json"), store, {
        encryptedStore: enc,
      });
      await memory.load();
      const saved = await memory.save({
        kind: "fact",
        text: `To be forgotten ${forgetCanary}`,
        provenanceClass: "owner_direct",
      });

      const archive = new ConversationArchive(
        join(env.dataDir, "conversations.jsonl"),
        makeStubEmbedder(),
        100,
        store,
        { encryptedStore: enc },
      );
      await archive.load();
      await archive.add({
        at: "2026-12-01T22:00:00.000Z",
        said: `Forget turn ${forgetCanary}`,
        reply: `Forget reply ${forgetCanary}`,
        outside: false,
      });

      expect(await memory.forget(saved.memory.id)).toBe(true);
      const removedTurn = await archive.removeLast();
      expect(removedTurn?.said).toContain(forgetCanary);

      store.vacuum();
      expect(memory.all()).toHaveLength(0);
      expect(archive.latest(10)).toHaveLength(0);
    } finally {
      store.close();
    }

    expect(await scanLiveStoreFilesForBytes(env.dataDir, forgetCanary)).toEqual([]);
  });

  // F11-T2-05
  it("[Tier 2][F11] corrupt non-SQLite her.db and future-version user_version 99 abort safely without overwriting existing data", async () => {
    const env = await makeIsolatedEnv("f11-t2-05");
    const ring = makeMemoryKeyring();
    const enc = new EncryptedStore({
      dataDir: env.dataDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: ring.keyring,
    });

    // 1. Corrupt non-SQLite garbage file must not be overwritten
    const corruptDbPath = join(env.dataDir, "corrupt-her.db");
    const garbage = Buffer.from(`NOT_A_SQLITE_FILE_${randomUUID()}`, "utf8");
    await writeFile(corruptDbPath, garbage, { mode: 0o600 });
    expect(() => new HerStore(corruptDbPath, { encryptedStore: enc })).toThrow();
    const afterCorrupt = await readFile(corruptDbPath);
    expect(afterCorrupt.equals(garbage)).toBe(true);

    // 2. Future layout version (> LAYOUT_VERSION) must throw StoreFromTheFuture and stay untouched
    const futureDbPath = join(env.dataDir, "future-her.db");
    const futureRaw = new DatabaseSync(futureDbPath);
    try {
      futureRaw.exec("CREATE TABLE sentinel_v99 (note TEXT NOT NULL);");
      futureRaw.prepare("INSERT INTO sentinel_v99 (note) VALUES (?)").run("keep-me-intact");
      futureRaw.exec("PRAGMA user_version = 99;");
    } finally {
      futureRaw.close();
    }

    expect(() => new HerStore(futureDbPath, { encryptedStore: enc })).toThrow(StoreFromTheFuture);

    const verifyFuture = new DatabaseSync(futureDbPath, { readOnly: true });
    try {
      expect(Number(verifyFuture.prepare("PRAGMA user_version").get()?.["user_version"] ?? 0)).toBe(
        99,
      );
      expect(verifyFuture.prepare("SELECT note FROM sentinel_v99").get()?.["note"]).toBe(
        "keep-me-intact",
      );
    } finally {
      verifyFuture.close();
    }
  });
});

import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ConversationArchive } from "../src/core/archive.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
  PROFILE_BACKUP_MAGIC,
} from "../src/core/profileBackup.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStubEmbedder(): Embedder {
  return {
    async embed(texts: readonly string[]) {
      return texts.map((text) => {
        const lower = text.toLowerCase();
        const a = lower.includes("cobalt") || lower.includes("espresso") ? 0.9 : 0.2;
        const b = lower.includes("vault") || lower.includes("storage") ? 0.9 : 0.2;
        const norm = Math.hypot(a, b, 0.1) || 1;
        return new Float32Array([a / norm, b / norm, 0.1 / norm]);
      });
    },
  };
}

function makeMemoryKeyring(): KeyringSecretBackend & { map: Map<string, Buffer> } {
  const map = new Map<string, Buffer>();
  return {
    map,
    getSecret(keyId: string): Buffer | null {
      const val = map.get(keyId);
      return val ? Buffer.from(val) : null;
    },
    setSecret(keyId: string, secret: Buffer): void {
      map.set(keyId, Buffer.from(secret));
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Mandatory Passphrase .anprof Profile Backup Hardening (F12)", () => {
  it("rejects missing, empty, or whitespace-only passphrases on export and leaves zero temp/archive files", async () => {
    const root = await makeTempDir("astra-bkp-req-pass-");
    const srcDir = join(root, "src");
    await mkdir(srcDir, { recursive: true });
    await writeFile(join(srcDir, "config.json"), '{"brain":"small"}\n', "utf8");

    const archivePath = join(root, "out", "profile.anprof");
    await expect(exportProfileBackup(srcDir, archivePath)).rejects.toThrow(/passphrase/i);
    await expect(exportProfileBackup(srcDir, archivePath, { passphrase: "" })).rejects.toThrow(
      /passphrase/i,
    );
    await expect(
      exportProfileBackup(srcDir, archivePath, { passphrase: "   \t\n  " }),
    ).rejects.toThrow(/passphrase/i);
    expect(existsSync(archivePath)).toBe(false);
    expect(existsSync(join(root, "out"))).toBe(false);
  });

  it("never includes raw keyring/secret files and leaves zero plaintext sensitive data in .anprof bytes on disk", async () => {
    const root = await makeTempDir("astra-bkp-canary-");
    const srcDir = join(root, "src");
    await mkdir(srcDir, { recursive: true });

    const apiSecret = "sk-canary-anprof-api-99887766";
    const memoryCanary = "MEMORY_CANARY_ZEBRA_QUARRY_4411";
    const convCanary = "CONVERSATION_CANARY_AURORA_7733";

    const enc = new EncryptedStore({ dataDir: srcDir, passphrase: "store-master-pass-1" });
    const cfg = new ConfigStore(join(srcDir, "config.json"));
    await cfg.load();
    await cfg.update({
      providers: {
        ...cfg.value.providers,
        openai: { enabled: false, apiKey: apiSecret, baseUrl: "https://api.openai.com/v1" },
      },
    });

    const db = new HerStore(join(srcDir, "her.db"), { encryptedStore: enc });
    const mem = new MemoryStore(join(srcDir, "memory.json"), db, { encryptedStore: enc });
    await mem.load();
    await mem.save({ kind: "fact", text: memoryCanary, pinned: true });

    const archive = new ConversationArchive(
      join(srcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      100,
      db,
      { encryptedStore: enc },
    );
    await archive.load();
    await archive.add({
      at: "2026-12-03T01:00:00Z",
      said: convCanary,
      reply: "Acknowledged canary.",
      outside: false,
    });
    db.close();

    // Seed forbidden files that must NEVER be packed into .anprof
    await writeFile(join(srcDir, ".memory.key"), randomBytes(32), { mode: 0o600 });
    await writeFile(join(srcDir, "secret.safe"), "safe-blob", { mode: 0o600 });
    await writeFile(join(srcDir, "model.key"), randomBytes(32), { mode: 0o600 });
    await writeFile(join(srcDir, "ipc.token"), "token-secret", { mode: 0o600 });
    await mkdir(join(srcDir, "keystore"), { recursive: true });
    await writeFile(join(srcDir, "keystore", "abc.safe"), "nested-safe", { mode: 0o600 });
    await mkdir(join(srcDir, "pre-restore-backups"), { recursive: true });
    await mkdir(join(srcDir, "quarantined-locked"), { recursive: true });

    const archivePath = join(root, "secure.anprof");
    const summary = await exportProfileBackup(srcDir, archivePath, {
      passphrase: "strong-export-passphrase",
      encryptedStore: enc,
    });

    const names = summary.files.map((f) => f.name);
    expect(names).toContain("config.json");
    expect(names).toContain("memory.enc");
    expect(names).toContain("her.db");
    for (const forbidden of [
      ".memory.key",
      "secret.safe",
      "model.key",
      "ipc.token",
      "daemon.sock",
    ]) {
      expect(names).not.toContain(forbidden);
    }

    const rawBytes = await readFile(archivePath);
    expect(rawBytes.includes(Buffer.from(apiSecret, "utf8"))).toBe(false);
    expect(rawBytes.includes(Buffer.from(memoryCanary, "utf8"))).toBe(false);
    expect(rawBytes.includes(Buffer.from(convCanary, "utf8"))).toBe(false);
    expect(rawBytes.includes(Buffer.from(PROFILE_BACKUP_MAGIC, "utf8"))).toBe(false);
    const outerJson = gunzipSync(rawBytes).toString("utf8");
    expect(outerJson).toContain("ASTRANAVI_PROFILE_ENC_V1");
    expect(outerJson).not.toContain(apiSecret);
    expect(outerJson).not.toContain(memoryCanary);
    expect(outerJson).not.toContain(PROFILE_BACKUP_MAGIC);
  });

  it("fails closed on missing/whitespace/wrong passphrase before creating targetDataDir or pre-restore-backups", async () => {
    const root = await makeTempDir("astra-bkp-fail-closed-");
    const srcDir = join(root, "src");
    await mkdir(srcDir, { recursive: true });
    await writeFile(join(srcDir, "config.json"), '{"brain":"standard"}\n', "utf8");

    const archivePath = join(root, "backup.anprof");
    await exportProfileBackup(srcDir, archivePath, { passphrase: "correct-passphrase" });

    // Non-existent targetDataDir must NOT be created on wrong/missing/whitespace passphrase
    const nonexistentTarget = join(root, "never-created-target");
    await expect(importProfileBackup(archivePath, nonexistentTarget)).rejects.toThrow(/passphrase/i);
    await expect(
      importProfileBackup(archivePath, nonexistentTarget, { passphrase: "   " }),
    ).rejects.toThrow(/passphrase/i);
    await expect(
      importProfileBackup(archivePath, nonexistentTarget, { passphrase: "wrong-passphrase" }),
    ).rejects.toThrow();
    expect(existsSync(nonexistentTarget)).toBe(false);

    // Existing targetDataDir must remain 100% untouched on wrong passphrase
    const existingTarget = join(root, "existing-target");
    await mkdir(existingTarget, { recursive: true });
    await writeFile(join(existingTarget, "config.json"), '{"brain":"keep-me"}\n', "utf8");
    await expect(
      importProfileBackup(archivePath, existingTarget, { passphrase: "wrong-passphrase" }),
    ).rejects.toThrow();
    expect(await readFile(join(existingTarget, "config.json"), "utf8")).toBe(
      '{"brain":"keep-me"}\n',
    );
    expect(existsSync(join(existingTarget, "pre-restore-backups"))).toBe(false);

    // Unencrypted ASTRANAVI_PROFILE_V1 archive is rejected by default
    const unencPath = join(root, "legacy-plain.anprof");
    await writeFile(
      unencPath,
      gzipSync(
        Buffer.from(
          JSON.stringify({
            magic: PROFILE_BACKUP_MAGIC,
            version: 1,
            exportedAt: new Date().toISOString(),
            files: [],
          }),
        ),
      ),
    );
    await expect(inspectProfileBackup(unencPath)).rejects.toThrow(/Unencrypted/i);
    await expect(importProfileBackup(unencPath, nonexistentTarget)).rejects.toThrow(/Unencrypted/i);
    expect(existsSync(nonexistentTarget)).toBe(false);
  });

  it("enforces O_NOFOLLOW|O_NONBLOCK against symlinks/FIFOs, consolidates her.db-wal on export, and cleans stale WAL/SHM/memory.json on import", async () => {
    const root = await makeTempDir("astra-bkp-wal-fifo-");
    const srcDir = join(root, "src");
    const dstDir = join(root, "dst");
    await mkdir(srcDir, { recursive: true });
    await mkdir(dstDir, { recursive: true });

    // Create her.db with an uncommitted WAL frame (open DB while exporting)
    const enc = new EncryptedStore({ dataDir: srcDir, passphrase: "wal-test-pass" });
    const dbPath = join(srcDir, "her.db");
    const db = new HerStore(dbPath, { encryptedStore: enc });
    const mem = new MemoryStore(join(srcDir, "memory.json"), db, { encryptedStore: enc });
    await mem.load();
    await mem.save({ kind: "fact", text: "WAL frame consolidated into export", pinned: true });
    expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);

    const archivePath = join(root, "wal-consolidated.anprof");
    await exportProfileBackup(srcDir, archivePath, {
      passphrase: "backup-wal-pass",
      encryptedStore: enc,
    });
    db.close();

    // Seed stale her.db-wal, her.db-shm, and memory.json in dstDir
    await writeFile(join(dstDir, "her.db-wal"), "stale-wal-garbage", { mode: 0o600 });
    await writeFile(join(dstDir, "her.db-shm"), "stale-shm-garbage", { mode: 0o600 });
    await writeFile(
      join(dstDir, "memory.json"),
      JSON.stringify({ version: 1, memories: [{ id: "old", kind: "fact", text: "stale-json" }] }),
      { mode: 0o600 },
    );

    const dstEnc = new EncryptedStore({ dataDir: dstDir, passphrase: "dst-new-store-pass" });
    const restored = await importProfileBackup(archivePath, dstDir, {
      passphrase: "backup-wal-pass",
      targetEncryptedStore: dstEnc,
    });
    expect(restored.restoredFiles).toEqual(expect.arrayContaining(["memory.enc", "her.db"]));
    expect(existsSync(join(dstDir, "her.db-wal"))).toBe(false);
    expect(existsSync(join(dstDir, "her.db-shm"))).toBe(false);
    expect(existsSync(join(dstDir, "memory.json"))).toBe(false);
    expect(restored.backupSnapshotDir).not.toBeNull();
    expect(existsSync(join(restored.backupSnapshotDir ?? "", "memory.json"))).toBe(true);

    const reopenedDb = new HerStore(join(dstDir, "her.db"), { encryptedStore: dstEnc });
    const reopenedMem = new MemoryStore(join(dstDir, "memory.json"), reopenedDb, {
      encryptedStore: dstEnc,
    });
    await reopenedMem.load();
    expect(reopenedMem.all().map((m) => m.text)).toContain("WAL frame consolidated into export");
    reopenedDb.close();

    // POSIX symlink and FIFO checks (without blocking)
    if (process.platform !== "win32") {
      const fifoSrc = await makeTempDir("astra-bkp-fifo-src-");
      execFileSync("mkfifo", [join(fifoSrc, "config.json")]);
      await expect(
        exportProfileBackup(fifoSrc, join(root, "fifo.anprof"), { passphrase: "p" }),
      ).rejects.toThrow(/Refused non-regular/i);

      const fifoArchive = join(root, "pipe.anprof");
      execFileSync("mkfifo", [fifoArchive]);
      await expect(inspectProfileBackup(fifoArchive, { passphrase: "p" })).rejects.toThrow(
        /Refused non-regular/i,
      );

      const symSrc = await makeTempDir("astra-bkp-sym-src-");
      await writeFile(join(root, "outside.json"), "{}");
      await symlink(join(root, "outside.json"), join(symSrc, "config.json"));
      await expect(
        exportProfileBackup(symSrc, join(root, "sym.anprof"), { passphrase: "p" }),
      ).rejects.toThrow(/Refused symlink/i);
    }
  });

  it("supports portable OS-keyring .anprof export and cross-keyring restore with intact FTS5 recall", async () => {
    const root = await makeTempDir("astra-bkp-portable-");
    const dataDirA = join(root, "machine-a");
    const dataDirB = join(root, "machine-b");
    mkdirSync(dataDirA, { recursive: true });
    mkdirSync(dataDirB, { recursive: true });

    const keyringA = makeMemoryKeyring();
    const keyringB = makeMemoryKeyring();
    const probe = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

    const encA = new EncryptedStore({
      dataDir: dataDirA,
      keyring: keyringA,
      secretBackend: probe,
    });
    encA.verifyKeyAccess();
    const dbA = new HerStore(join(dataDirA, "her.db"), { encryptedStore: encA });
    const memA = new MemoryStore(join(dataDirA, "memory.json"), dbA, { encryptedStore: encA });
    await memA.load();
    await memA.save({
      kind: "fact",
      text: "Cobalt vault storage pool runs ZFS mirror",
      points: ["64GB ECC"],
      pinned: true,
    });
    const arcA = new ConversationArchive(
      join(dataDirA, "conversations.jsonl"),
      makeStubEmbedder(),
      100,
      dbA,
      { encryptedStore: encA },
    );
    await arcA.load();
    await arcA.add({
      at: "2026-12-03T02:00:00Z",
      said: "Where is the espresso grinder?",
      reply: "Inside the cobalt cabinet.",
      outside: false,
    });
    dbA.settle();
    dbA.close();

    const archivePath = join(root, "portable-keyring.anprof");
    const summary = await exportProfileBackup(dataDirA, archivePath, {
      passphrase: "portable-transfer-pass",
      encryptedStore: encA,
    });
    expect(summary.storeKeyMode).toBe("backup-passphrase");

    // Simulate Machine A's keyring being completely gone; Machine B has a brand-new keyring
    keyringA.map.clear();
    const encB = new EncryptedStore({
      dataDir: dataDirB,
      keyring: keyringB,
      secretBackend: probe,
    });

    const restored = await importProfileBackup(archivePath, dataDirB, {
      passphrase: "portable-transfer-pass",
      targetEncryptedStore: encB,
    });
    expect(restored.restoredFiles).toEqual(
      expect.arrayContaining(["memory.enc", "her.db"]),
    );

    const dbB = new HerStore(join(dataDirB, "her.db"), { encryptedStore: encB });
    const memB = new MemoryStore(join(dataDirB, "memory.json"), dbB, { encryptedStore: encB });
    await memB.load();
    expect(memB.all().map((m) => m.text)).toContain("Cobalt vault storage pool runs ZFS mirror");

    const recallB = new Recall(memB, makeStubEmbedder(), dbB);
    const hits = await recallB.hybridSearch("cobalt storage", { allowLexicalFallback: true });
    expect(hits.abstained).toBe(false);
    expect(hits.results[0]?.memory.text).toContain("Cobalt vault storage");

    const arcB = new ConversationArchive(
      join(dataDirB, "conversations.jsonl"),
      makeStubEmbedder(),
      100,
      dbB,
      { encryptedStore: encB },
    );
    await arcB.load();
    const arcHits = await arcB.search("espresso", 3);
    expect(arcHits).toHaveLength(1);
    expect(arcHits[0]?.turn.reply).toContain("cobalt cabinet");
    dbB.close();
  });
});

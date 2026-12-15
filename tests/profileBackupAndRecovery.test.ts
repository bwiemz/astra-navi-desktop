import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Embedder } from "../src/core/embedder.ts";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  KeyUnavailableError,
  RECOVERY_ENVELOPE_FILE,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import {
  formatRecoveryKey,
  hasRecoveryEnvelope,
  parseRecoveryKey,
  quarantineLockedDataDir,
  recoverEncryptedStoreAccess,
} from "../src/core/keyRecovery.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ConversationArchive } from "../src/core/archive.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
  readPreRestoreBackupFile,
  PROFILE_BACKUP_MAGIC,
} from "../src/core/profileBackup.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { runCli } from "../src/cli/index.ts";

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
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
        openai: {
          enabled: false,
          model: "gpt-4.1",
          apiKey: apiSecret,
          baseUrl: "https://api.openai.com/v1",
        },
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
    // Only the names she writes today: beside her sealed data, a plain config.json is not one.
    expect(names).not.toContain("config.json");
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
    // With a store to seal with, the copy of what was replaced is sealed and opens to it.
    expect(existsSync(join(restored.backupSnapshotDir ?? "", "memory.json"))).toBe(false);
    const replacedMemory = await readPreRestoreBackupFile(
      dstEnc,
      restored.backupSnapshotDir ?? "",
      "memory.json",
    );
    expect(replacedMemory.toString("utf8")).toContain("stale-json");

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
    // Permanent binary SDFT adapter directory stays preserved across profile restore (like models/).
    const sdftAdaptersDir = join(dataDirB, "sdft-adapters");
    await mkdir(sdftAdaptersDir, { recursive: true });
    await writeFile(join(sdftAdaptersDir, "epoch-keep.gguf"), "GGUF_KEPT_ON_RESTORE");
    await importProfileBackup(archivePath, dataDirB, {
      passphrase: "portable-transfer-pass",
      targetEncryptedStore: encB,
    });
    expect(existsSync(join(sdftAdaptersDir, "epoch-keep.gguf"))).toBe(true);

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

describe("Key/Passphrase Recovery & Quarantine (F12)", () => {
  it("formats and parses checksummed ANRK1 recovery keys and rejects invalid/corrupted keys", () => {
    const raw = randomBytes(32);
    const formatted = formatRecoveryKey(raw);
    expect(formatted).toMatch(/^ANRK1(-[0-9A-F]{4}){17}$/);
    expect(parseRecoveryKey(formatted).equals(raw)).toBe(true);
    expect(parseRecoveryKey(formatted.toLowerCase().replace(/-/g, " ")).equals(raw)).toBe(true);

    // Mutate one hex digit to break checksum
    const last = formatted.slice(-1);
    const corrupted = `${formatted.slice(0, -1)}${last === "0" ? "1" : "0"}`;
    expect(() => parseRecoveryKey(corrupted)).toThrow(/checksum/i);
    expect(() => parseRecoveryKey("BAD-1234")).toThrow(/prefix/i);
    expect(() => parseRecoveryKey("   ")).toThrow(/empty/i);
  });

  it("recovers OS-keyring AstraDaemon data via recovery-envelope.json passphrase and ANRK1 recovery key without data loss", async () => {
    const dataDir = await makeTempDir("astra-key-rec-");
    const keyring = makeMemoryKeyring();
    const probe = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

    // 1. Start daemon with OS keyring, write data, and export Recovery Key + Recovery Passphrase
    const d1 = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring,
      secretBackend: probe,
    });
    await d1.start();
    const enc1 = d1.getEncryptedStore();
    if (!enc1) throw new Error("Expected encryptedStore");
    await d1.getMemoryStore()?.save({
      kind: "fact",
      text: "Recovery canary obsidian-compass-8821",
      pinned: true,
    });
    // The recovery key a user is given: made by the daemon `astra recovery-key new` talks to,
    // then confirmed as saved. A recovery-slot key, never the raw data key the keyring holds.
    const rpcCtx = { emitEvent: () => undefined };
    const issued = (await d1.getRegisteredRpcHandler("recoveryKey.new")?.({}, rpcCtx)) as {
      recoveryKey: string;
    };
    const { recoveryKey } = issued;
    expect(recoveryKey).toMatch(/^ANRK1-/);
    expect(await d1.getRegisteredRpcHandler("recoveryKey.ack")?.({ recoveryKey }, rpcCtx)).toEqual({
      acknowledged: true,
    });
    const [rawDataKey] = [...keyring.map.values()];
    if (!rawDataKey) throw new Error("no data key in the keyring");
    expect(parseRecoveryKey(recoveryKey).equals(rawDataKey)).toBe(false);
    await expect(enc1.createRecoveryEnvelope("   ")).rejects.toThrow(/empty|whitespace/i);
    await enc1.createRecoveryEnvelope("my-recovery-pass-42");
    expect(hasRecoveryEnvelope(dataDir)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(join(dataDir, RECOVERY_ENVELOPE_FILE)).mode & 0o777).toBe(0o600);
    }
    // recovery-envelope.json must NOT be treated as hkdf *.enc ciphertext
    expect(detectExistingCiphertextSync(dataDir)).not.toContain(RECOVERY_ENVELOPE_FILE);
    const envRaw = await readFile(join(dataDir, RECOVERY_ENVELOPE_FILE), "utf8");
    expect(envRaw).not.toContain(rawDataKey.toString("hex"));
    expect(envRaw).not.toContain(parseRecoveryKey(recoveryKey).toString("hex"));
    await d1.stop();

    // 2. Simulate OS keychain key loss: daemon.start() fails closed with KeyUnavailableError
    keyring.map.clear();
    const dLocked = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring,
      secretBackend: probe,
    });
    await expect(dLocked.start()).rejects.toThrow(KeyUnavailableError);
    expect(keyring.map.size).toBe(0);

    // 3. Wrong recovery passphrase & wrong recovery key fail closed without touching keyring
    await expect(
      recoverEncryptedStoreAccess({
        dataDir,
        recoveryPassphrase: "wrong-recovery-pass",
        keyring,
        secretBackend: probe,
      }),
    ).rejects.toThrow();
    expect(keyring.map.size).toBe(0);

    const wrongKey = formatRecoveryKey(randomBytes(32));
    await expect(
      recoverEncryptedStoreAccess({
        dataDir,
        recoveryKey: wrongKey,
        keyring,
        secretBackend: probe,
      }),
    ).rejects.toThrow();
    expect(keyring.map.size).toBe(0);

    // 4. Valid recovery passphrase unwraps recovery-envelope.json and re-binds keyring
    const recEnv = await recoverEncryptedStoreAccess({
      dataDir,
      recoveryPassphrase: "my-recovery-pass-42",
      keyring,
      secretBackend: probe,
    });
    expect(recEnv.method).toBe("recovery-envelope");
    expect(recEnv.reboundToKeyring).toBe(true);
    expect(keyring.map.size).toBe(1);

    const d2 = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring,
      secretBackend: probe,
    });
    await d2.start();
    expect(d2.getMemoryStore()?.all().map((m) => m.text)).toContain(
      "Recovery canary obsidian-compass-8821",
    );
    await d2.stop();

    // 5. Lose keyring again -> recover via ANRK1 recovery key -> re-binds keyring
    keyring.map.clear();
    const recKey = await recoverEncryptedStoreAccess({
      dataDir,
      recoveryKey,
      keyring,
      secretBackend: probe,
    });
    expect(recKey.method).toBe("recovery-key");
    expect(recKey.reboundToKeyring).toBe(true);

    const d3 = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring,
      secretBackend: probe,
    });
    await d3.start();
    expect(d3.getMemoryStore()?.all().map((m) => m.text)).toContain(
      "Recovery canary obsidian-compass-8821",
    );
    await d3.stop();
  });

  it("handles recovery-envelope.json atomically on rotateKey() commit and rollback, and supports direct scrypt fallback", async () => {
    const dir = await makeTempDir("astra-rec-rotate-");
    const keyring = makeMemoryKeyring();
    const probe = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

    const enc = new EncryptedStore({ dataDir: dir, keyring, secretBackend: probe });
    const mem = new MemoryStore(join(dir, "memory.json"), undefined, { encryptedStore: enc });
    await mem.load();
    await mem.save({ kind: "fact", text: "Rotate envelope test", pinned: false });
    await enc.createRecoveryEnvelope("old-envelope-pass");
    expect(hasRecoveryEnvelope(dir)).toBe(true);

    // Failed rotateKey (keyring throws) preserves recovery-envelope.json cleanly
    const throwingKeyring: KeyringSecretBackend = {
      getSecret: (id) => keyring.getSecret(id),
      setSecret: () => {
        throw new Error("keyring write denied");
      },
    };
    const encFail = new EncryptedStore({
      dataDir: dir,
      keyring: throwingKeyring,
      secretBackend: probe,
    });
    await expect(encFail.rotateKey(randomBytes(32))).rejects.toThrow();
    expect(hasRecoveryEnvelope(dir)).toBe(true);

    // Successful rotateKey to new key invalidates/removes stale recovery-envelope.json
    const newKey = randomBytes(32);
    await enc.rotateKey(newKey);
    expect(hasRecoveryEnvelope(dir)).toBe(false);

    // Direct scrypt passphrase store recovery (without recovery-envelope.json)
    const scryptDir = await makeTempDir("astra-rec-scrypt-");
    const scryptEnc = new EncryptedStore({ dataDir: scryptDir, passphrase: "direct-pass-99" });
    const scryptMem = new MemoryStore(join(scryptDir, "memory.json"), undefined, {
      encryptedStore: scryptEnc,
    });
    await scryptMem.load();
    await scryptMem.save({ kind: "fact", text: "Direct scrypt fact", pinned: true });

    const keyring2 = makeMemoryKeyring();
    const recDirect = await recoverEncryptedStoreAccess({
      dataDir: scryptDir,
      recoveryPassphrase: "direct-pass-99",
      keyring: keyring2,
      secretBackend: probe,
    });
    expect(recDirect.method).toBe("passphrase");
    expect(recDirect.reboundToKeyring).toBe(true);
    expect(recDirect.rotatedToKeyring).toBe(true);

    const reboundEnc = new EncryptedStore({
      dataDir: scryptDir,
      keyring: keyring2,
      secretBackend: probe,
    });
    const reboundMem = new MemoryStore(join(scryptDir, "memory.json"), undefined, {
      encryptedStore: reboundEnc,
    });
    await reboundMem.load();
    expect(reboundMem.all()[0]?.text).toBe("Direct scrypt fact");
  });

  it("quarantineLockedDataDir moves ciphertext safely without silent deletion and refuses unconfirmed or symlinked targets", async () => {
    const dir = await makeTempDir("astra-quarantine-");
    const keyring = makeMemoryKeyring();
    const probe = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

    const d1 = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring,
      secretBackend: probe,
    });
    await d1.start();
    await d1.getMemoryStore()?.save({ kind: "fact", text: "Locked fact", pinned: true });
    await d1.getEncryptedStore()?.createRecoveryEnvelope("env-pass");
    await d1.stop();

    await expect(
      quarantineLockedDataDir(dir, { confirmQuarantine: false }),
    ).rejects.toThrow(/confirmQuarantine/i);
    expect(detectExistingCiphertextSync(dir).length).toBeGreaterThan(0);

    const res = await quarantineLockedDataDir(dir, { confirmQuarantine: true });
    expect(res.quarantineDir).not.toBeNull();
    expect(res.movedFiles).toEqual(
      expect.arrayContaining(["memory.enc", "her.db", "config.enc", RECOVERY_ENVELOPE_FILE]),
    );
    expect(detectExistingCiphertextSync(dir)).toEqual([]);
    expect(hasRecoveryEnvelope(dir)).toBe(false);
    // Her settings are sealed with the same key, so they are set aside with the rest (kept,
    // not deleted), and no readable copy of them is left behind.
    expect(existsSync(join(dir, "config.enc"))).toBe(false);
    expect(existsSync(join(dir, "config.json"))).toBe(false);
    for (const f of res.movedFiles) {
      expect(existsSync(join(res.quarantineDir ?? "", f))).toBe(true);
    }

    // Fresh daemon boot succeeds cleanly after quarantine
    keyring.map.clear();
    const dFresh = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring,
      secretBackend: probe,
    });
    await dFresh.start();
    expect(dFresh.getMemoryStore()?.all()).toEqual([]);
    await dFresh.stop();

    // Symlink safety on recovery-envelope.json
    if (process.platform !== "win32") {
      const symDir = await makeTempDir("astra-rec-sym-");
      const target = join(symDir, "outside.json");
      await writeFile(target, "{}");
      await symlink(target, join(symDir, RECOVERY_ENVELOPE_FILE));
      expect(hasRecoveryEnvelope(symDir)).toBe(false);
      await expect(
        recoverEncryptedStoreAccess({ dataDir: symDir, recoveryPassphrase: "p" }),
      ).rejects.toThrow(/Refused symlink/i);
      await expect(
        quarantineLockedDataDir(symDir, { confirmQuarantine: true }),
      ).rejects.toThrow(/Refused symlink/i);
    }
  });

  it("surfaces actionable KeyUnavailableError recovery guidance in CLI runCli()", async () => {
    const dir = await makeTempDir("astra-cli-rec-");
    const stderrChunks: string[] = [];
    const code = await runCli(["health"], {
      stdout: { write: () => undefined },
      stderr: { write: (c) => stderrChunks.push(c) },
      createDaemon: () =>
        ({
          async start() {
            throw new KeyUnavailableError({
              reason: "key_missing_for_existing_ciphertext",
              dataDir: dir,
              existingCiphertextFiles: ["memory.enc"],
            });
          },
          async stop() {
            return;
          },
        }) as unknown as AstraDaemon,
    });
    expect(code).toBe(1);
    const errText = stderrChunks.join("");
    expect(errText).toContain("ASTRA_NAVI_PASSPHRASE");
    expect(errText).toContain("ANRK1-");
  });

  it("rolls back quarantined-locked files back to targetDataDir if commit fails after quarantine during lockedRecoveryKeyring import", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;

    const root = await makeTempDir("astra-bkp-quarantine-rollback-");
    const srcDir = join(root, "src");
    const dstDir = join(root, "dst");
    await mkdir(srcDir, { recursive: true });
    await mkdir(dstDir, { recursive: true });

    const srcKeyring = makeMemoryKeyring();
    const srcEnc = new EncryptedStore({
      dataDir: srcDir,
      keyring: srcKeyring,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
    });
    const srcDb = new HerStore(join(srcDir, "her.db"), { encryptedStore: srcEnc });
    const srcMem = new MemoryStore(join(srcDir, "memory.json"), srcDb, { encryptedStore: srcEnc });
    await srcMem.load();
    await srcMem.save({ kind: "fact", text: "Backup payload", pinned: true });
    srcDb.close();

    const archivePath = join(root, "backup.anprof");
    await exportProfileBackup(srcDir, archivePath, {
      passphrase: "rollback-pass",
      encryptedStore: srcEnc,
    });

    const dstKeyring = makeMemoryKeyring();
    const dstEnc = new EncryptedStore({
      dataDir: dstDir,
      keyring: dstKeyring,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
    });
    const dstDb = new HerStore(join(dstDir, "her.db"), { encryptedStore: dstEnc });
    const dstMem = new MemoryStore(join(dstDir, "memory.json"), dstDb, { encryptedStore: dstEnc });
    await dstMem.load();
    await dstMem.save({ kind: "fact", text: "Original locked payload", pinned: true });
    await dstEnc.createRecoveryEnvelope("dst-rec-pass");
    dstDb.close();
    await writeFile(join(dstDir, "config.json"), '{"brain":"small"}\n', { mode: 0o600 });
    dstKeyring.map.clear();

    // Make pre-restore-backups read-only so pre-flight passes but snapshotting config.json fails after quarantine
    await mkdir(join(dstDir, "pre-restore-backups"), { mode: 0o500 });
    try {
      await expect(
        importProfileBackup(archivePath, dstDir, {
          passphrase: "rollback-pass",
          lockedRecoveryKeyring: {
            keyring: dstKeyring,
            secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
          },
        }),
      ).rejects.toThrow();

      // Original locked files and recovery-envelope.json must be rolled back into dstDir
      expect(existsSync(join(dstDir, "memory.enc"))).toBe(true);
      expect(existsSync(join(dstDir, "her.db"))).toBe(true);
      expect(hasRecoveryEnvelope(dstDir)).toBe(true);
      expect(existsSync(join(dstDir, "quarantined-locked"))).toBe(false);
    } finally {
      await chmod(join(dstDir, "pre-restore-backups"), 0o700).catch(() => undefined);
    }
  });
});

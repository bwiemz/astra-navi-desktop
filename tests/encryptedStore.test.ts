import { existsSync, statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationArchive } from "../src/core/archive.ts";
import type { Embedder } from "../src/core/embedder.ts";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  KeyUnavailableError,
} from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  EmailConnector,
  MemoryConnectorManager,
  ScreenTimelineConnector,
} from "../src/core/memoryConnectors/index.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
} from "../src/core/profileBackup.ts";
import { Recall } from "../src/core/recall.ts";
import { resolveLocalSecretBackend, withoutSecrets } from "../src/core/secrets.ts";
import { HerStore, LAYOUT_VERSION } from "../src/core/store.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-enc-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStubEmbedder(): Embedder {
  return {
    async embed(texts) {
      return texts.map((text) => {
        const vec = new Float32Array(8);
        const lower = text.toLowerCase();
        if (lower.includes("zfs") || lower.includes("storage")) vec[0] = 1;
        if (lower.includes("arch") || lower.includes("linux")) vec[1] = 1;
        if (lower.includes("coffee") || lower.includes("espresso")) vec[2] = 1;
        vec[7] = 0.25;
        const norm = Math.hypot(...vec) || 1;
        for (let i = 0; i < vec.length; i += 1) vec[i] = (vec[i] ?? 0) / norm;
        return vec;
      });
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("F2.1 Secrets Hardening, EncryptedStore, and At-Rest Store Integration", () => {
  it("hardens withoutSecrets against Google AIza, AWS AKIA, and PEM private keys", () => {
    const sample = [
      "google=AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGew12",
      "aws=AKIAIOSFODNN7EXAMPLE",
      "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEIPayloadSecretData\n-----END EC PRIVATE KEY-----",
      "header only -----BEGIN RSA PRIVATE KEY-----",
    ].join("\n");

    const scrubbed = withoutSecrets(sample);
    expect(scrubbed).not.toContain("AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBGew12");
    expect(scrubbed).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(scrubbed).not.toContain("MHcCAQEEIPayloadSecretData");
    expect(scrubbed).not.toContain("-----BEGIN RSA PRIVATE KEY-----");
    expect(scrubbed).toContain("[redacted-private-key]");
  });

  it("enforces passphrase rules, authenticated envelopes, key rotation, and zero .tmp files", async () => {
    const dir = await makeTempDir();
    expect(() => new EncryptedStore({ dataDir: dir, passphrase: "" })).toThrow(/empty/i);
    expect(() => new EncryptedStore({ dataDir: "" })).toThrow();

    const storeV1 = new EncryptedStore({ dataDir: dir, passphrase: "alpha-passphrase-strong-1" });
    await storeV1.writeEncrypted("notes.enc", "highly-sensitive-medical-record");
    const mode = statSync(join(dir, "notes.enc")).mode & 0o777;
    expect(mode).toBe(0o600);

    const diskText = await readFile(join(dir, "notes.enc"), "utf8");
    expect(diskText).not.toContain("highly-sensitive-medical-record");
    expect((await storeV1.readEncrypted("notes.enc")).toString("utf8")).toBe(
      "highly-sensitive-medical-record",
    );

    const wrongPass = new EncryptedStore({ dataDir: dir, passphrase: "wrong-passphrase" });
    await expect(wrongPass.readEncrypted("notes.enc")).rejects.toThrow();

    // Rotate key and confirm old passphrase fails
    const rotated = await storeV1.rotateKey("beta-passphrase-strong-2");
    expect(rotated.rotatedFiles).toBe(1);

    const storeV2 = new EncryptedStore({ dataDir: dir, passphrase: "beta-passphrase-strong-2" });
    expect((await storeV2.readEncrypted("notes.enc")).toString("utf8")).toBe(
      "highly-sensitive-medical-record",
    );

    const staleV1 = new EncryptedStore({ dataDir: dir, passphrase: "alpha-passphrase-strong-1" });
    await expect(staleV1.readEncrypted("notes.enc")).rejects.toThrow();

    // Tamper tag / ciphertext / truncation rejection
    const raw = await readFile(join(dir, "notes.enc"));
    const tampered = Buffer.from(raw);
    tampered[tampered.length - 5] = (tampered[tampered.length - 5] ?? 0) ^ 0xff;
    await writeFile(join(dir, "notes.enc"), tampered);
    await expect(storeV2.readEncrypted("notes.enc")).rejects.toThrow();

    await writeFile(join(dir, "truncated.enc"), '{"version":1,"alg":"aes-256-gcm"}');
    await expect(storeV2.readEncrypted("truncated.enc")).rejects.toThrow();

    // Reject path traversal & symlinks
    await expect(storeV2.writeEncrypted("../escape.enc", "bad")).rejects.toThrow();
    await symlink(join(dir, "notes.enc"), join(dir, "link.enc"));
    await expect(storeV2.readEncrypted("link.enc")).rejects.toThrow(/symlink/i);

    const files = await readdir(dir);
    expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  it("refuses sibling .memory.key default and fails closed with KeyUnavailableError when keyring is unavailable", async () => {
    const dirNoKeyring = await makeTempDir("astra-nokeyring-");
    const encUnavailable = new EncryptedStore({
      dataDir: dirNoKeyring,
      secretBackend: { platform: "linux", safeStorageAvailable: false, hasSecretService: false },
    });
    expect(encUnavailable.secretBackendResolution.backend).toBe("owner-file-0600");
    expect(encUnavailable.secretBackendResolution.degraded).toBe(true);
    expect(() => encUnavailable.verifyKeyAccess()).toThrow(KeyUnavailableError);
    await expect(encUnavailable.writeEncrypted("state.enc", "secret")).rejects.toMatchObject({
      code: "KEY_UNAVAILABLE",
      reason: "keyring_unavailable",
      ciphertextDetected: false,
      recoverySupported: true,
    });
    expect(existsSync(join(dirNoKeyring, ".memory.key"))).toBe(false);
    expect(existsSync(join(dirNoKeyring, "state.enc"))).toBe(false);

    const encNoCreds = new EncryptedStore({ dataDir: dirNoKeyring });
    expect(() => encNoCreds.verifyKeyAccess()).toThrow(KeyUnavailableError);
    expect(existsSync(join(dirNoKeyring, ".memory.key"))).toBe(false);

    const keyringMap = new Map<string, Buffer>();
    const dirKeyring = await makeTempDir("astra-keyring-");
    const encRing = new EncryptedStore({
      dataDir: dirKeyring,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: {
        getSecret: (id) => keyringMap.get(id) ?? null,
        setSecret: (id, sec) => {
          keyringMap.set(id, Buffer.from(sec));
        },
      },
    });
    expect(encRing.secretBackendResolution.backend).toBe("os-keyring");
    expect(encRing.verifyKeyAccess().available).toBe(true);
    await encRing.writeEncrypted("state.enc", "keyring-secret-beta");
    expect(keyringMap.size).toBe(1);
    expect(existsSync(join(dirKeyring, ".memory.key"))).toBe(false);
    expect((await encRing.readEncrypted("state.enc")).toString("utf8")).toBe(
      "keyring-secret-beta",
    );
  });

  it("never generates or overwrites a key when existing ciphertext is present (memory.enc, conversations.enc, sealed her.db) and fails closed in ConversationArchive.load()", async () => {
    const dir = await makeTempDir("astra-existing-cipher-");
    const keyringMap = new Map<string, Buffer>();
    const makeRingStore = (locked = false) =>
      new EncryptedStore({
        dataDir: dir,
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
        keyring: {
          getSecret: (id) => {
            if (locked) throw new Error("Secret Service collection locked");
            return keyringMap.get(id) ?? null;
          },
          setSecret: (id, sec) => {
            if (locked) throw new Error("Secret Service collection locked");
            keyringMap.set(id, Buffer.from(sec));
          },
        },
      });

    // Seed memory.enc, conversations.enc, and sealed her.db
    const initial = makeRingStore(false);
    const db = new HerStore(join(dir, "her.db"), { encryptedStore: initial });
    const mem = new MemoryStore(join(dir, "memory.json"), db, { encryptedStore: initial });
    await mem.load();
    await mem.save({ kind: "fact", text: "Vault key must never be overwritten" });
    const ep = new EpisodicGraph(db);
    ep.recordEpisode({
      kind: "contextual_event",
      contextBucket: "test",
      activeApp: "editor",
      mode: "coding",
      summary: "Sealed episode summary",
    });
    db.settle();
    db.close();

    const fileArchive = new ConversationArchive(join(dir, "conversations.jsonl"), makeStubEmbedder(), 50, undefined, {
      encryptedStore: initial,
    });
    await fileArchive.load();
    await fileArchive.add({
      at: "2026-12-01T12:00:00.000Z",
      said: "Keep my conversation encrypted",
      reply: "Stored inside conversations.enc",
      outside: false,
    });

    const detected = detectExistingCiphertextSync(dir);
    expect(detected).toEqual(["conversations.enc", "her.db", "memory.enc"]);
    // Probing her.db read-only must not create WAL/SHM if none existed after close()
    const diskEntries = await readdir(dir);
    expect(diskEntries).not.toContain("her.db-wal");
    expect(diskEntries).not.toContain("her.db-shm");

    // Simulate keyring wiped/missing key -> must NOT generate a new key or call setSecret
    keyringMap.clear();
    let setSecretCalls = 0;
    const missingKeyEnc = new EncryptedStore({
      dataDir: dir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: {
        getSecret: () => null,
        setSecret: () => {
          setSecretCalls += 1;
        },
      },
    });
    const statusMissing = missingKeyEnc.getKeyStatus();
    expect(statusMissing.available).toBe(false);
    expect(statusMissing.reason).toBe("key_missing_for_existing_ciphertext");
    expect(statusMissing.existingCiphertextFiles).toEqual(["conversations.enc", "her.db", "memory.enc"]);

    expect(() => missingKeyEnc.verifyKeyAccess()).toThrow(KeyUnavailableError);
    expect(setSecretCalls).toBe(0);
    expect(existsSync(join(dir, ".memory.key"))).toBe(false);

    // HerStore, MemoryStore, and ConversationArchive must fail closed instead of opening/overwriting
    expect(() => new HerStore(join(dir, "her.db"), { encryptedStore: missingKeyEnc })).toThrow(
      KeyUnavailableError,
    );
    const closedMem = new MemoryStore(join(dir, "memory.json"), undefined, {
      encryptedStore: missingKeyEnc,
    });
    await expect(closedMem.load()).rejects.toThrow(KeyUnavailableError);
    const closedArchive = new ConversationArchive(
      join(dir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: missingKeyEnc },
    );
    await expect(closedArchive.load()).rejects.toThrow(KeyUnavailableError);
    expect(setSecretCalls).toBe(0);

    // Locked keyring throws KeyUnavailableError("keyring_locked")
    const lockedEnc = makeRingStore(true);
    expect(lockedEnc.getKeyStatus().reason).toBe("keyring_locked");
    await expect(lockedEnc.readEncrypted("memory.enc")).rejects.toMatchObject({
      code: "KEY_UNAVAILABLE",
      reason: "keyring_locked",
      ciphertextDetected: true,
    });

    // Wrong passphrase on ConversationArchive file-only mode must also throw instead of swallowing
    const wrongArchiveEnc = new EncryptedStore({ dataDir: dir, passphrase: "wrong-archive-pass" });
    const wrongArchive = new ConversationArchive(
      join(dir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: wrongArchiveEnc },
    );
    await expect(wrongArchive.load()).rejects.toThrow();
  });

  it("migrates MemoryStore, ConversationArchive, and HerStore to encrypted storage preserving search & LAYOUT_VERSION 5", async () => {
    const dir = await makeTempDir("astra-migrate-");
    const memJsonPath = join(dir, "memory.json");
    const archivePath = join(dir, "conversations.jsonl");
    const dbPath = join(dir, "her.db");

    // 1. Seed legacy plaintext memory.json & conversations.jsonl
    const plainMem = new MemoryStore(memJsonPath);
    await plainMem.load();
    await plainMem.save({
      kind: "fact",
      text: "Primary ZFS storage pool is tank-alpha",
      provenanceClass: "owner_direct",
    });
    expect(existsSync(memJsonPath)).toBe(true);
    expect(statSync(memJsonPath).mode & 0o777).toBe(0o600);

    const embedder = makeStubEmbedder();
    const plainArchive = new ConversationArchive(archivePath, embedder, 100);
    await plainArchive.load();
    await plainArchive.add({
      at: "2026-12-01T10:00:00.000Z",
      said: "Where is our espresso roast kept?",
      reply: "Top pantry shelf in the tin canister.",
      outside: false,
    });
    expect(existsSync(archivePath)).toBe(true);

    // 2. Re-open with EncryptedStore attached -> auto-migrates and wipes plaintext
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "migration-passphrase-123" });
    const db = new HerStore(dbPath, { encryptedStore: enc });
    expect(LAYOUT_VERSION).toBe(5);
    expect(db.one<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(5);

    const encMem = new MemoryStore(memJsonPath, db, { encryptedStore: enc });
    await encMem.load();
    expect(existsSync(memJsonPath)).toBe(false);
    expect(existsSync(join(dir, "memory.enc"))).toBe(true);
    expect(encMem.all()).toHaveLength(1);

    const encArchive = new ConversationArchive(archivePath, embedder, 100, db, {
      encryptedStore: enc,
    });
    await encArchive.load();
    expect(existsSync(archivePath)).toBe(false);
    expect(encArchive.count).toBe(1);
    expect(encArchive.latest(1)[0]?.reply).toContain("Top pantry shelf");

    const epGraph = new EpisodicGraph(db);
    const epId = epGraph.recordEpisode({
      kind: "contextual_event",
      contextBucket: "morning:coding:kate",
      activeApp: "kate",
      mode: "coding",
      summary: "Confidential encrypted episode summary zebra-99",
      context: { fileUri: "/home/user/notes/zebra.md" },
    });
    expect(epGraph.getEpisode(epId)?.summary).toContain("zebra-99");

    // Verify FTS5 & vector search still work over encrypted store
    const recall = new Recall(encMem, embedder, db);
    const recalled = await recall.hybridSearch("ZFS storage pool tank-alpha", {
      allowLexicalFallback: true,
    });
    expect(recalled.abstained).toBe(false);
    expect(recalled.results[0]?.memory.text).toContain("tank-alpha");

    const arcHits = await encArchive.search("espresso roast", 3);
    expect(arcHits).toHaveLength(1);
    expect(arcHits[0]?.turn.reply).toContain("Top pantry shelf");

    db.settle();
    db.close();

    // Verify ZERO plaintext strings leaked on disk inside her.db or memory.enc
    const rawDbBytes = await readFile(dbPath);
    expect(rawDbBytes.includes(Buffer.from("tank-alpha", "utf8"))).toBe(false);
    expect(rawDbBytes.includes(Buffer.from("espresso", "utf8"))).toBe(false);
    expect(rawDbBytes.includes(Buffer.from("zebra-99", "utf8"))).toBe(false);
    const rawMemEnc = await readFile(join(dir, "memory.enc"), "utf8");
    expect(rawMemEnc).not.toContain("tank-alpha");
  });

  it("supports passphrase-encrypted profileBackup export, inspect, and restore", async () => {
    const src = await makeTempDir("astra-bkp-src-");
    const dst = await makeTempDir("astra-bkp-dst-");
    const enc = new EncryptedStore({ dataDir: src, passphrase: "local-store-pass" });
    const mem = new MemoryStore(join(src, "memory.json"), undefined, { encryptedStore: enc });
    await mem.load();
    await mem.save({ kind: "fact", text: "Encrypted profile backup fact", pinned: true });

    const archivePath = join(src, "backup.astrabackup");
    const summary = await exportProfileBackup(src, archivePath, {
      passphrase: "backup-envelope-pass",
    });
    expect(summary.files.some((f) => f.name === "memory.enc")).toBe(true);

    // Fails without passphrase or with wrong passphrase
    await expect(inspectProfileBackup(archivePath)).rejects.toThrow(/passphrase/i);
    await expect(inspectProfileBackup(archivePath, { passphrase: "wrong" })).rejects.toThrow();

    const inspected = await inspectProfileBackup(archivePath, {
      passphrase: "backup-envelope-pass",
    });
    expect(inspected.files.length).toBe(summary.files.length);

    const restored = await importProfileBackup(archivePath, dst, {
      passphrase: "backup-envelope-pass",
    });
    expect(restored.restoredFiles).toContain("memory.enc");

    const dstEnc = new EncryptedStore({ dataDir: dst, passphrase: "local-store-pass" });
    const dstMem = new MemoryStore(join(dst, "memory.json"), undefined, { encryptedStore: dstEnc });
    await dstMem.load();
    expect(dstMem.all()[0]?.text).toBe("Encrypted profile backup fact");
  });

  it("rotateKey() re-seals SQLite columns and recomputes FTS5 blindToken indexes across Archive, EpisodicGraph, MemoryStore, Connectors, and ScreenTimeline", async () => {
    const dir = await makeTempDir("astra-rotate-sql-");
    const srcDir = await makeTempDir("astra-rotate-src-");
    const emlPath = join(srcDir, "alert.eml");
    await writeFile(
      emlPath,
      "From: ops@local.test\r\nSubject: ZFS Scrub Report\r\n\r\nNVMe pool titanium-vault passed scrub.",
      "utf8",
    );

    const enc = new EncryptedStore({ dataDir: dir, passphrase: "pass-one-initial" });
    const dbPath = join(dir, "her.db");
    const db = new HerStore(dbPath, { encryptedStore: enc });
    const embedder = makeStubEmbedder();

    const archive = new ConversationArchive(join(dir, "conversations.jsonl"), embedder, 100, db, {
      encryptedStore: enc,
    });
    await archive.load();
    await archive.add({
      at: "2026-12-01T09:00:00.000Z",
      said: "Where did we put the espresso grinder?",
      reply: "Inside the oak cabinet beside the sink.",
      outside: false,
    });

    const memory = new MemoryStore(join(dir, "memory.json"), db, { encryptedStore: enc });
    await memory.load();
    await memory.save({
      kind: "fact",
      text: "Primary storage cluster runs ZFS mirror cobalt-reef",
      points: ["64GB ECC memory"],
      provenanceClass: "owner_direct",
    });

    const episodic = new EpisodicGraph(db);
    const epId = episodic.recordEpisode({
      at: "2026-12-01T14:00:00.000Z",
      kind: "contextual_event",
      contextBucket: "afternoon:call:okular",
      activeApp: "org.kde.okular",
      mode: "meeting",
      summary: "Reviewed obsidian-spec.pdf during Tuesday call with Dave",
      context: {
        windowTitle: "obsidian-spec.pdf",
        fileUri: join(dir, "obsidian-spec.pdf"),
        calendarEvent: "Architecture Sync",
        participants: ["Dave", "Clarissa"],
        transcriptExcerpt: "Clarissa approved the obsidian-spec schema.",
        url: "https://internal.local/specs/obsidian",
      },
    });

    const manager = new MemoryConnectorManager({
      dataDir: dir,
      memoryStore: memory,
      store: db,
      encryptedStore: enc,
      connectors: [new EmailConnector({ sources: [emlPath] })],
    });
    await manager.ingestAll();

    const timeline = new ScreenTimelineConnector({
      dataDir: dir,
      memoryStore: memory,
      store: db,
      encryptedStore: enc,
      enabled: true,
    });
    await timeline.start();
    await timeline.recordActivity({
      app: "org.kde.kate",
      title: "top-secret-roadmap.md",
      url: "https://intranet.local/roadmap",
      path: join(dir, "top-secret-roadmap.md"),
      timestamp: "2026-12-01T15:00:00.000Z",
    });

    // Rotate WITHOUT passing { store } — relies on HerStore auto-registration
    const rot1 = await enc.rotateKey("pass-two-rotated");
    expect(rot1.rotatedFiles).toBeGreaterThanOrEqual(1);
    expect(rot1.rotatedStores).toBe(1);

    // Existing instances still read and search seamlessly under new key
    expect(archive.latest(1)[0]?.reply).toContain("oak cabinet");
    expect((await archive.search("espresso grinder", 3))[0]?.turn.reply).toContain("oak cabinet");
    const epAfter = episodic.getEpisode(epId);
    expect(epAfter?.summary).toContain("obsidian-spec.pdf");
    expect(epAfter?.context?.participants).toEqual(["Dave", "Clarissa"]);
    expect(episodic.queryEpisodes({ participant: "Clarissa", query: "Tuesday" })).toHaveLength(1);
    const recall = new Recall(memory, embedder, db);
    const hit = await recall.hybridSearch("ZFS storage cobalt-reef", { allowLexicalFallback: true });
    expect(hit.abstained).toBe(false);
    const cobaltHit = hit.results.find((r) => r.memory.text.includes("cobalt-reef"));
    expect(cobaltHit).toBeDefined();
    expect(cobaltHit?.channels?.lexical).toBeGreaterThan(0);
    expect(
      db.all<{ id: string }>(
        "SELECT id FROM memory_words WHERE memory_words MATCH ?",
        `"${enc.blindToken("cobalt")}"`,
      ),
    ).toHaveLength(1);
    expect(manager.search("titanium-vault")).toHaveLength(1);
    db.close();

    // Re-open closed DB with fresh EncryptedStore under old vs new passphrase
    const staleEnc = new EncryptedStore({ dataDir: dir, passphrase: "pass-one-initial" });
    const staleDb = new HerStore(dbPath, { encryptedStore: staleEnc });
    const staleArc = new ConversationArchive(join(dir, "conversations.jsonl"), embedder, 100, staleDb);
    const staleEp = new EpisodicGraph(staleDb);
    expect(() => staleArc.latest(1)).toThrow();
    expect(() => staleEp.getEpisode(epId)).toThrow();
    staleDb.close();

    const freshEnc = new EncryptedStore({ dataDir: dir, passphrase: "pass-two-rotated" });
    const freshDb = new HerStore(dbPath, { encryptedStore: freshEnc });
    const freshArc = new ConversationArchive(join(dir, "conversations.jsonl"), embedder, 100, freshDb);
    const freshEp = new EpisodicGraph(freshDb);
    const freshMem = new MemoryStore(join(dir, "memory.json"), freshDb, { encryptedStore: freshEnc });
    await freshMem.load();
    const freshManager = new MemoryConnectorManager({
      dataDir: dir,
      memoryStore: freshMem,
      store: freshDb,
      encryptedStore: freshEnc,
      connectors: [],
    });

    expect(freshArc.latest(1)[0]?.said).toContain("espresso grinder");
    expect((await freshArc.search("espresso oak cabinet", 3))[0]?.turn.said).toContain(
      "espresso grinder",
    );
    expect(
      freshDb.all<{ rowid: number }>(
        "SELECT rowid FROM turn_words WHERE turn_words MATCH ?",
        `"${freshEnc.blindToken("oak")}"`,
      ),
    ).toHaveLength(1);
    expect(freshEp.getEpisode(epId)?.context?.participants).toEqual(["Dave", "Clarissa"]);
    expect(freshManager.search("titanium-vault")[0]?.text).toContain("titanium-vault");
    freshDb.close();

    // Rotate closed her.db on disk via a third passphrase without an open HerStore handle
    await freshEnc.rotateKey("pass-three-closed-db");
    const thirdEnc = new EncryptedStore({ dataDir: dir, passphrase: "pass-three-closed-db" });
    const thirdDb = new HerStore(dbPath, { encryptedStore: thirdEnc });
    expect(new EpisodicGraph(thirdDb).getEpisode(epId)?.summary).toContain("obsidian-spec.pdf");
    thirdDb.close();

    // Verify zero plaintext leaked in her.db after rotations
    const rawDb = await readFile(dbPath);
    for (const secretStr of [
      "oak cabinet",
      "cobalt-reef",
      "Clarissa",
      "titanium-vault",
      "top-secret-roadmap.md",
    ]) {
      expect(rawDb.includes(Buffer.from(secretStr, "utf8"))).toBe(false);
    }
  });

  it("covers LocalSecretBackendProbe across darwin/win32/linux and os-keyring key rotation", async () => {
    expect(resolveLocalSecretBackend({ platform: "darwin", safeStorageAvailable: true })).toEqual({
      backend: "os-keyring",
      degraded: false,
      notice: null,
    });
    expect(resolveLocalSecretBackend({ platform: "win32", safeStorageAvailable: false }).backend).toBe(
      "owner-file-0600",
    );
    expect(
      resolveLocalSecretBackend({
        platform: "linux",
        safeStorageAvailable: true,
        hasSecretService: false,
      }).backend,
    ).toBe("owner-file-0600");

    const keyring = new Map<string, Buffer>();
    const dir = await makeTempDir("astra-ring-rot-");
    const enc = new EncryptedStore({
      dataDir: dir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: {
        getSecret: (id) => keyring.get(id) ?? null,
        setSecret: (id, sec) => {
          keyring.set(id, Buffer.from(sec));
        },
      },
    });
    await enc.writeEncrypted("ring.enc", "keyring-v1-secret");
    const key2 = new Uint8Array(32).fill(0x5a);
    await enc.rotateKey(key2);
    expect((await enc.readEncrypted("ring.enc")).toString("utf8")).toBe("keyring-v1-secret");
    expect([...keyring.values()][0]?.equals(Buffer.from(key2))).toBe(true);
  });
});

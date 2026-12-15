import { createHash } from "node:crypto";
import { copyFileSync, existsSync, statSync } from "node:fs";
import { chmod, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationArchive } from "../src/core/archive.ts";
import type { Embedder } from "../src/core/embedder.ts";
import {
  detectExistingCiphertextSync,
  EncryptedStore,
  KEY_SLOTS_FILE,
  KeyUnavailableError,
} from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  EmailConnector,
  MemoryConnectorManager,
} from "../src/core/memoryConnectors/index.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  inspectProfileBackup,
} from "../src/core/profileBackup.ts";
import { Recall } from "../src/core/recall.ts";
import { lookupKey, openMeta, sealMeta } from "../src/core/sealedColumns.ts";
import { resolveLocalSecretBackend, withoutSecrets } from "../src/core/secrets.ts";
import { HerStore, LAYOUT_VERSION } from "../src/core/store.ts";
import { expectModeSync } from "./helpers/posixModes.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

/** When the seeded screen timeline row happened: sealed in the row's `meta`. */
const TIMELINE_AT = "2026-12-01T15:00:07.000Z";

/** What a note's row keeps in its sealed `meta` (see step 6 of the store's layout). */
function factMeta(at: string): Record<string, unknown> {
  return {
    kind: "fact",
    namespace: "",
    provenanceClass: "owner_direct",
    sourceTurnId: null,
    episodeId: null,
    validFrom: at,
    validUntil: null,
    ingestedAt: at,
    invalidatedByEpisodeId: null,
    quarantined: 0,
    confidence: 1,
    hits: 0,
  };
}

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
    expectModeSync(join(dir, "notes.enc"), 0o600);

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
    expectModeSync(memJsonPath, 0o600);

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
    expect(LAYOUT_VERSION).toBe(6);
    expect(db.one<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(6);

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

    // Seed legacy screen_timeline row directly to verify EncryptedStore rotation on legacy schema
    db.ensureM2Tables();
    db.together(() => {
      const rowId = db.run(
        "INSERT INTO screen_timeline (app, title, url, path) VALUES ('', '', '', '')",
      );
      db.run(
        `UPDATE screen_timeline SET app = ?, title = ?, url = ?, path = ?, meta = ? WHERE id = ?`,
        enc.sealField("org.kde.kate", `st:${rowId}:app`),
        enc.sealField("top-secret-roadmap.md", `st:${rowId}:title`),
        enc.sealField("https://intranet.local/roadmap", `st:${rowId}:url`),
        enc.sealField(join(dir, "top-secret-roadmap.md"), `st:${rowId}:path`),
        sealMeta(enc, "screen_timeline", [rowId], {
          timestamp: TIMELINE_AT,
          durationMs: 0,
        }),
        rowId,
      );
    });
    const timelineMeta = (store: HerStore, key: EncryptedStore): unknown =>
      openMeta(
        key,
        "screen_timeline",
        [1],
        store.one<{ meta: string }>("SELECT meta FROM screen_timeline WHERE id = 1")?.meta,
      )["timestamp"];
    expect(timelineMeta(db, enc)).toBe(TIMELINE_AT);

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
    // A row's sealed `meta` (when it happened) is sealed again with the new key as well.
    expect(timelineMeta(db, enc)).toBe(TIMELINE_AT);
    db.close();

    // Re-open closed DB with fresh EncryptedStore under old vs new passphrase
    const staleEnc = new EncryptedStore({ dataDir: dir, passphrase: "pass-one-initial" });
    expect(() => staleEnc.verifyKeyAccess()).toThrow();
    expect(() => new HerStore(dbPath, { encryptedStore: staleEnc })).toThrow();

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
    expect(timelineMeta(freshDb, freshEnc)).toBe(TIMELINE_AT);
    freshDb.close();

    // Rotate closed her.db on disk via a third passphrase without an open HerStore handle
    await freshEnc.rotateKey("pass-three-closed-db");
    const thirdEnc = new EncryptedStore({ dataDir: dir, passphrase: "pass-three-closed-db" });
    const thirdDb = new HerStore(dbPath, { encryptedStore: thirdEnc });
    expect(new EpisodicGraph(thirdDb).getEpisode(epId)?.summary).toContain("obsidian-spec.pdf");
    expect(timelineMeta(thirdDb, thirdEnc)).toBe(TIMELINE_AT);
    thirdDb.close();

    // Verify zero plaintext leaked in her.db after rotations
    const rawDb = await readFile(dbPath);
    for (const secretStr of [
      "oak cabinet",
      "cobalt-reef",
      "Clarissa",
      "titanium-vault",
      "top-secret-roadmap.md",
      TIMELINE_AT,
    ]) {
      expect(rawDb.includes(Buffer.from(secretStr, "utf8"))).toBe(false);
    }
    // 15 scrypt runs (about 100-200 ms of blocked CPU each), two key rotations that re-seal every
    // store, and the stores opened again after each: about 1.2 s here and 2.8 s on a CI runner,
    // against Linux's 5 s default. On a runner where every file ran 1.7-1.9 times slower it ran past 5 s
    // (job 151910414668). 20 s still fails a hang.
  }, testLimit(20_000));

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

  it("refuses to overwrite existing .enc ciphertext after failed load() or un-loaded writes in ConversationArchive & MemoryStore", async () => {
    const sha256 = async (path: string) =>
      createHash("sha256").update(await readFile(path)).digest("hex");

    // 1. ConversationArchive (file-only): failed load() (corrupt & wrong passphrase) and un-loaded add()/removeLast()
    const arcDir = await makeTempDir("astra-arc-guard-");
    const arcEnc = new EncryptedStore({ dataDir: arcDir, passphrase: "correct-arc-passphrase" });
    const arcSeed = new ConversationArchive(
      join(arcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: arcEnc },
    );
    await arcSeed.load();
    await arcSeed.add({
      at: "2026-12-03T01:00:00.000Z",
      said: "original turn one",
      reply: "original reply one",
      outside: false,
    });
    const arcEncPath = join(arcDir, "conversations.enc");
    const arcHashBefore = await sha256(arcEncPath);

    // Wrong key -> load() throws -> subsequent add() must throw and preserve conversations.enc
    const wrongArcEnc = new EncryptedStore({ dataDir: arcDir, passphrase: "wrong-arc-passphrase" });
    const wrongArc = new ConversationArchive(
      join(arcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: wrongArcEnc },
    );
    await expect(wrongArc.load()).rejects.toThrow();
    await expect(
      wrongArc.add({
        at: "2026-12-03T02:00:00.000Z",
        said: "overwrite attempt",
        reply: "should fail",
        outside: false,
      }),
    ).rejects.toThrow();
    expect(await sha256(arcEncPath)).toBe(arcHashBefore);

    // Un-loaded ConversationArchive when conversations.enc already exists -> add() & removeLast() must throw
    const unloadedArc = new ConversationArchive(
      join(arcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: arcEnc },
    );
    await expect(
      unloadedArc.add({
        at: "2026-12-03T03:00:00.000Z",
        said: "unloaded overwrite",
        reply: "should fail",
        outside: false,
      }),
    ).rejects.toThrow(/before load\(\)/i);
    await expect(unloadedArc.removeLast()).rejects.toThrow(/before load\(\)/i);
    expect(await sha256(arcEncPath)).toBe(arcHashBefore);

    // Corrupt conversations.enc -> load() throws -> add() throws and preserves file
    const corruptArcDir = await makeTempDir("astra-arc-corrupt-");
    const corruptArcEnc = new EncryptedStore({ dataDir: corruptArcDir, passphrase: "arc-pass" });
    const cSeed = new ConversationArchive(
      join(corruptArcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: corruptArcEnc },
    );
    await cSeed.load();
    await cSeed.add({
      at: "2026-12-03T01:00:00.000Z",
      said: "keep me",
      reply: "intact",
      outside: false,
    });
    const cEncPath = join(corruptArcDir, "conversations.enc");
    const cRaw = Buffer.from(await readFile(cEncPath));
    cRaw[cRaw.length - 10] = (cRaw[cRaw.length - 10] ?? 0) ^ 0xff;
    await writeFile(cEncPath, cRaw);
    const cHash = await sha256(cEncPath);

    const cReload = new ConversationArchive(
      join(corruptArcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: corruptArcEnc },
    );
    await expect(cReload.load()).rejects.toThrow();
    await expect(
      cReload.add({
        at: "2026-12-03T02:00:00.000Z",
        said: "clobber",
        reply: "nope",
        outside: false,
      }),
    ).rejects.toThrow();
    expect(await sha256(cEncPath)).toBe(cHash);

    // Fresh non-existent .enc store still supports multi-add without explicit load()
    const freshArcDir = await makeTempDir("astra-arc-fresh-");
    const freshArc = new ConversationArchive(
      join(freshArcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: new EncryptedStore({ dataDir: freshArcDir, passphrase: "fresh-pass" }) },
    );
    await freshArc.add({ at: "2026-12-03T01:00:00.000Z", said: "first", reply: "r1", outside: false });
    await freshArc.add({ at: "2026-12-03T01:01:00.000Z", said: "second", reply: "r2", outside: false });
    expect(freshArc.count).toBe(2);

    // 2. MemoryStore: failed load() and un-loaded mutating calls refuse to overwrite memory.enc
    const memDir = await makeTempDir("astra-mem-guard-");
    const memEnc = new EncryptedStore({ dataDir: memDir, passphrase: "correct-mem-passphrase" });
    const memSeed = new MemoryStore(join(memDir, "memory.json"), undefined, {
      encryptedStore: memEnc,
    });
    await memSeed.load();
    await memSeed.save({ kind: "fact", text: "original memory fact", provenanceClass: "owner_direct" });
    const memEncPath = join(memDir, "memory.enc");
    const memHashBefore = await sha256(memEncPath);

    const wrongMemEnc = new EncryptedStore({ dataDir: memDir, passphrase: "wrong-mem-passphrase" });
    const wrongMem = new MemoryStore(join(memDir, "memory.json"), undefined, {
      encryptedStore: wrongMemEnc,
    });
    await expect(wrongMem.load()).rejects.toThrow();
    await expect(
      wrongMem.save({ kind: "fact", text: "overwrite", provenanceClass: "owner_direct" }),
    ).rejects.toThrow();
    await expect(
      wrongMem.applyPreferenceMutation({
        subject: "ui",
        field: "theme",
        value: "dark",
        source_event: {},
      }),
    ).rejects.toThrow();
    await expect(
      wrongMem.addGraphEdge({
        sourceEntity: "a",
        relation: "b",
        targetEntity: "c",
        provenanceClass: "owner_direct",
      }),
    ).rejects.toThrow();
    await expect(wrongMem.invalidateFact("nonexistent")).rejects.toThrow();
    expect(await sha256(memEncPath)).toBe(memHashBefore);

    const unloadedMem = new MemoryStore(join(memDir, "memory.json"), undefined, {
      encryptedStore: memEnc,
    });
    await expect(
      unloadedMem.save({ kind: "fact", text: "unloaded overwrite", provenanceClass: "owner_direct" }),
    ).rejects.toThrow(/before load\(\)/i);
    await expect(
      unloadedMem.applyPreferenceMutation({
        subject: "ui",
        field: "theme",
        value: "light",
        source_event: {},
      }),
    ).rejects.toThrow(/before load\(\)/i);
    expect(await sha256(memEncPath)).toBe(memHashBefore);
  });

  it(
    "verifies sealed her.db rows per table, detects her.db-wal without creating her.db-shm, and rejects whitespace-only passphrases",
    { timeout: testLimit(15_000) },
    async () => {
    // 1. Whitespace-only passphrases rejected in constructor & rotateKey()
    const wsDir = await makeTempDir("astra-ws-pass-");
    expect(() => new EncryptedStore({ dataDir: wsDir, passphrase: "   " })).toThrow(
      KeyUnavailableError,
    );
    expect(() => new EncryptedStore({ dataDir: wsDir, passphrase: "\t\n" })).toThrow(/empty/i);
    const validEnc = new EncryptedStore({ dataDir: wsDir, passphrase: "valid-passphrase-1" });
    await expect(validEnc.rotateKey("   ")).rejects.toThrow(/empty/i);

    // 2. Sealed her.db ONLY (no memory.enc) + wrong passphrase fails closed across all 6 sealed tables
    const tableBuilders: {
      name: string;
      seed: (db: HerStore, enc: EncryptedStore) => Promise<void> | void;
    }[] = [
      {
        name: "turns",
        seed: async (db, enc) => {
          const arc = new ConversationArchive(
            join(dirnamePlaceholder(db.filePath), "conversations.jsonl"),
            makeStubEmbedder(),
            50,
            db,
            { encryptedStore: enc },
          );
          await arc.load();
          await arc.add({ at: "2026-12-03T01:00:00.000Z", said: "q", reply: "a", outside: false });
        },
      },
      {
        name: "memory_facts",
        seed: (db, enc) => {
          db.run(
            `INSERT INTO memory_facts (id, subject, field, value, text, meta)
             VALUES (?, ?, ?, ?, ?, ?)`,
            "f1",
            enc.sealField("subj", "fact:f1:subject"),
            enc.sealField("fld", "fact:f1:field"),
            enc.sealField("val", "fact:f1:value"),
            enc.sealField("sealed fact text", "fact:f1:text"),
            sealMeta(enc, "memory_facts", ["f1"], factMeta("2026-12-03T01:00:00.000Z")),
          );
        },
      },
      {
        name: "episodes",
        seed: (db) => {
          new EpisodicGraph(db).recordEpisode({
            kind: "contextual_event",
            contextBucket: "test",
            activeApp: "kate",
            mode: "coding",
            summary: "sealed episode only",
          });
        },
      },
      {
        name: "episode_contexts",
        seed: (db) => {
          db.ensureM2Tables();
          new EpisodicGraph(db).recordEpisode({
            kind: "contextual_event",
            contextBucket: "test",
            activeApp: "kate",
            mode: "coding",
            summary: "ep with context",
            context: { windowTitle: "secret-doc.md", url: "https://internal.local/doc" },
          });
        },
      },
      {
        name: "connector_items",
        seed: async (db, enc) => {
          db.ensureM2Tables();
          const srcDir = await makeTempDir("astra-conn-src-");
          const eml = join(srcDir, "msg.eml");
          await writeFile(eml, "From: a@b.test\r\nSubject: Secret\r\n\r\nHidden body.", "utf8");
          const mem = new MemoryStore(join(dirnamePlaceholder(db.filePath), "memory.json"), db, {
            encryptedStore: enc,
          });
          const mgr = new MemoryConnectorManager({
            dataDir: dirnamePlaceholder(db.filePath),
            memoryStore: mem,
            store: db,
            encryptedStore: enc,
            connectors: [new EmailConnector({ sources: [eml] })],
          });
          await mgr.ingestAll();
          db.run("DELETE FROM memory_facts");
          await rm(join(dirnamePlaceholder(db.filePath), "memory.enc"), { force: true });
          // Item ids are keyed with the content key (made with the note of its upgrade); only
          // her.db's rows are under test here.
          await rm(join(dirnamePlaceholder(db.filePath), "content-key.enc"), { force: true });
          await rm(join(dirnamePlaceholder(db.filePath), "content-key-upgrade.enc"), {
            force: true,
          });
        },
      },
      {
        name: "screen_timeline",
        seed: async (db, enc) => {
          db.ensureM2Tables();
          db.together(() => {
            const rowId = db.run(
              "INSERT INTO screen_timeline (app, title, url, path) VALUES ('', '', '', '')",
            );
            db.run(
              `UPDATE screen_timeline SET app = ?, title = ?, url = ?, path = ?, meta = ? WHERE id = ?`,
              enc.sealField("kate", `st:${rowId}:app`),
              enc.sealField("secret.ts", `st:${rowId}:title`),
              enc.sealField("https://local.test", `st:${rowId}:url`),
              enc.sealField("/tmp/secret.ts", `st:${rowId}:path`),
              sealMeta(enc, "screen_timeline", [rowId], {
                timestamp: "2026-12-03T01:00:00.000Z",
                durationMs: 0,
              }),
              rowId,
            );
          });
          db.run("DELETE FROM memory_facts");
          await rm(join(dirnamePlaceholder(db.filePath), "memory.enc"), { force: true });
        },
      },
    ];

    for (const tc of tableBuilders) {
      const tDir = await makeTempDir(`astra-sealed-${tc.name}-`);
      const rightEnc = new EncryptedStore({ dataDir: tDir, passphrase: "right-table-pass" });
      const dbPath = join(tDir, "her.db");
      const db = new HerStore(dbPath, { encryptedStore: rightEnc });
      await tc.seed(db, rightEnc);
      db.close();

      // Ensure NO memory.enc exists; only her.db is present
      expect(existsSync(join(tDir, "memory.enc"))).toBe(false);
      expect(detectExistingCiphertextSync(tDir)).toEqual(["her.db"]);

      const wrongEnc = new EncryptedStore({ dataDir: tDir, passphrase: "wrong-table-pass" });
      expect(() => wrongEnc.verifyKeyAccess()).toThrow();
      expect(() => new HerStore(dbPath, { encryptedStore: wrongEnc })).toThrow();
      // Probing / failing must not create WAL/SHM sidecars
      expect(existsSync(`${dbPath}-wal`)).toBe(false);
      expect(existsSync(`${dbPath}-shm`)).toBe(false);
    }

    // 3. detectExistingCiphertextSync with her.db + her.db-wal (NO her.db-shm) must NOT create her.db-shm
    const walDir = await makeTempDir("astra-wal-probe-");
    const walEnc = new EncryptedStore({ dataDir: walDir, passphrase: "wal-probe-pass" });
    const walDbPath = join(walDir, "her.db");
    const walDb = new HerStore(walDbPath, { encryptedStore: walEnc });
    new EpisodicGraph(walDb).recordEpisode({
      kind: "contextual_event",
      contextBucket: "wal",
      activeApp: "kate",
      mode: "coding",
      summary: "uncheckpointed wal secret",
    });
    // Close without settling or remove -shm after open so -wal exists without -shm
    // (simulate torn/uncheckpointed WAL without SHM)
    walDb.close();
    // Write a synthetic valid WAL containing an enc:v1: token without -shm
    const sealedToken = walEnc.sealField("wal-only-secret", "ep:99:summary");
    await writeFile(`${walDbPath}-wal`, Buffer.from(`WALHDR\0${sealedToken}\0`, "utf8"));
    expect(existsSync(`${walDbPath}-shm`)).toBe(false);

    expect(detectExistingCiphertextSync(walDir)).toEqual(["her.db"]);
    expect(existsSync(`${walDbPath}-shm`)).toBe(false);
    const wrongWalEnc = new EncryptedStore({ dataDir: walDir, passphrase: "wrong-wal-pass" });
    expect(() => wrongWalEnc.verifyKeyAccess()).toThrow();
    expect(existsSync(`${walDbPath}-shm`)).toBe(false);
  });

  it("handles uncheckpointed her.db-wal SQLite overflow pages (>= 2.9 KB) and UTF-8 envelope contexts without creating her.db-shm", async () => {
    // 1. Overflow-page sealed field (4500 chars) in uncheckpointed her.db-wal (schema-only her.db, no -shm)
    const srcDir = await makeTempDir("astra-wal-ovf-src-");
    const unchkDir = await makeTempDir("astra-wal-ovf-unchk-");
    const rightEnc = new EncryptedStore({ dataDir: srcDir, passphrase: "wal-overflow-pass" });
    const srcDbPath = join(srcDir, "her.db");
    const srcDb = new HerStore(srcDbPath, { encryptedStore: rightEnc });
    srcDb.ensureM2Tables();
    srcDb.settle();

    const longText = "overflow-secret-".repeat(285); // ~4560 chars -> exceeds SQLite inline page size
    expect(longText.length).toBeGreaterThan(2900);
    srcDb.run(
      "INSERT INTO turns (id, said, reply, meta) VALUES (1, ?, ?, ?)",
      rightEnc.sealField(longText, "turn:said"),
      rightEnc.sealField("short reply", "turn:reply"),
      sealMeta(rightEnc, "turns", [1], { at: "2026-12-03T06:00:00.000Z", outside: 0 }),
    );
    srcDb.run(
      `INSERT INTO connector_items (id, source_kind, source_uri, title, text, tags_json, metadata_json, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "conn-ovf-1",
      lookupKey(rightEnc, "connector-kind", "email"),
      rightEnc.sealField("imap://inbox/1", "conn:conn-ovf-1:source_uri"),
      rightEnc.sealField("Subject", "conn:conn-ovf-1:title"),
      rightEnc.sealField("connector-ovf-".repeat(220), "conn:conn-ovf-1:text"),
      rightEnc.sealField("[]", "conn:conn-ovf-1:tags"),
      rightEnc.sealField("{}", "conn:conn-ovf-1:metadata"),
      sealMeta(rightEnc, "connector_items", ["conn-ovf-1"], {
        sourceKind: "email",
        timestamp: "2026-12-03T06:00:00.000Z",
        provenanceClass: "imported",
      }),
    );

    // Snapshot uncheckpointed her.db + her.db-wal WITHOUT her.db-shm (key-slots.json holds the
    // passphrase-wrapped data key, so it travels with the database)
    expect(statSync(`${srcDbPath}-wal`).size).toBeGreaterThan(0);
    copyFileSync(srcDbPath, join(unchkDir, "her.db"));
    copyFileSync(`${srcDbPath}-wal`, join(unchkDir, "her.db-wal"));
    copyFileSync(join(srcDir, KEY_SLOTS_FILE), join(unchkDir, KEY_SLOTS_FILE));
    srcDb.close();

    expect(existsSync(join(unchkDir, "her.db-shm"))).toBe(false);
    expect(detectExistingCiphertextSync(unchkDir)).toEqual(["her.db"]);
    expect(existsSync(join(unchkDir, "her.db-shm"))).toBe(false);

    // Right passphrase succeeds
    const validProbeEnc = new EncryptedStore({ dataDir: unchkDir, passphrase: "wal-overflow-pass" });
    expect(validProbeEnc.verifyKeyAccess().available).toBe(true);
    expect(existsSync(join(unchkDir, "her.db-shm"))).toBe(false);

    // Wrong passphrase fails closed
    const wrongProbeEnc = new EncryptedStore({ dataDir: unchkDir, passphrase: "wrong-overflow-pass" });
    expect(() => wrongProbeEnc.verifyKeyAccess()).toThrow();
    expect(existsSync(join(unchkDir, "her.db-shm"))).toBe(false);

    // Missing keyring key fails closed with KeyUnavailableError and 0 setSecret calls
    let setSecretCalls = 0;
    const missingRingEnc = new EncryptedStore({
      dataDir: unchkDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: {
        getSecret: () => null,
        setSecret: () => {
          setSecretCalls += 1;
        },
      },
    });
    expect(() => missingRingEnc.verifyKeyAccess()).toThrowError(
      expect.objectContaining({
        code: "KEY_UNAVAILABLE",
        reason: "key_missing_for_existing_ciphertext",
      }),
    );
    expect(setSecretCalls).toBe(0);
    expect(existsSync(join(unchkDir, "her.db-shm"))).toBe(false);

    // 2. Multi-byte UTF-8 envelope context (fact:café-日本語-id:text) in uncheckpointed WAL & synthetic WAL fallback
    const utfSrcDir = await makeTempDir("astra-wal-utf8-src-");
    const utfUnchkDir = await makeTempDir("astra-wal-utf8-unchk-");
    const utfEnc = new EncryptedStore({ dataDir: utfSrcDir, passphrase: "utf8-wal-pass" });
    const utfDbPath = join(utfSrcDir, "her.db");
    const utfDb = new HerStore(utfDbPath, { encryptedStore: utfEnc });
    utfDb.ensureM2Tables();
    utfDb.settle();

    const utfId = "café-日本語-id";
    utfDb.run(
      `INSERT INTO memory_facts (id, subject, field, value, text, meta)
       VALUES (?, ?, ?, ?, ?, ?)`,
      utfId,
      utfEnc.sealField("subj", `fact:${utfId}:subject`),
      utfEnc.sealField("fld", `fact:${utfId}:field`),
      utfEnc.sealField("val", `fact:${utfId}:value`),
      utfEnc.sealField("UTF8 wal secret text", `fact:${utfId}:text`),
      sealMeta(utfEnc, "memory_facts", [utfId], factMeta("2026-12-03T06:00:00.000Z")),
    );
    copyFileSync(utfDbPath, join(utfUnchkDir, "her.db"));
    copyFileSync(`${utfDbPath}-wal`, join(utfUnchkDir, "her.db-wal"));
    copyFileSync(join(utfSrcDir, KEY_SLOTS_FILE), join(utfUnchkDir, KEY_SLOTS_FILE));
    utfDb.close();

    const utfVerifyRight = new EncryptedStore({ dataDir: utfUnchkDir, passphrase: "utf8-wal-pass" });
    expect(utfVerifyRight.verifyKeyAccess().available).toBe(true);
    const utfVerifyWrong = new EncryptedStore({ dataDir: utfUnchkDir, passphrase: "wrong-utf8-pass" });
    expect(() => utfVerifyWrong.verifyKeyAccess()).toThrow();
    expect(existsSync(join(utfUnchkDir, "her.db-shm"))).toBe(false);

    // Synthetic WAL fallback with multi-byte UTF-8 context also verifies cleanly under right passphrase
    const synthDir = await makeTempDir("astra-wal-utf8-synth-");
    const synthEnc = new EncryptedStore({ dataDir: synthDir, passphrase: "synth-utf8-pass" });
    const synthDbPath = join(synthDir, "her.db");
    const synthDb = new HerStore(synthDbPath, { encryptedStore: synthEnc });
    synthDb.ensureM2Tables();
    synthDb.close();
    const utfSealed = synthEnc.sealField("synth utf8 secret", `fact:${utfId}:text`);
    await writeFile(`${synthDbPath}-wal`, Buffer.from(`WALHDR\0${utfSealed}\0`, "utf8"));
    expect(detectExistingCiphertextSync(synthDir)).toEqual(["her.db"]);
    const synthVerifyRight = new EncryptedStore({ dataDir: synthDir, passphrase: "synth-utf8-pass" });
    expect(synthVerifyRight.verifyKeyAccess().available).toBe(true);
    const synthVerifyWrong = new EncryptedStore({ dataDir: synthDir, passphrase: "wrong-synth-pass" });
    expect(() => synthVerifyWrong.verifyKeyAccess()).toThrow();
  });

  it("guards ConversationArchive.clear() after failed/un-loaded load and auto-resolves EncryptedStore in MemoryStore with in-memory HerStore", async () => {
    const sha256 = async (path: string) =>
      createHash("sha256").update(await readFile(path)).digest("hex");

    // 1. ConversationArchive.clear() refuses to delete conversations.enc after failed load or un-loaded state
    const arcDir = await makeTempDir("astra-arc-clear-guard-");
    const rightArcEnc = new EncryptedStore({ dataDir: arcDir, passphrase: "right-clear-pass" });
    const seedArc = new ConversationArchive(
      join(arcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: rightArcEnc },
    );
    await seedArc.load();
    await seedArc.add({
      at: "2026-12-03T06:10:00.000Z",
      said: "do not delete me",
      reply: "preserved",
      outside: false,
    });
    const arcEncPath = join(arcDir, "conversations.enc");
    const arcHash = await sha256(arcEncPath);

    const wrongArc = new ConversationArchive(
      join(arcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: new EncryptedStore({ dataDir: arcDir, passphrase: "wrong-clear-pass" }) },
    );
    await expect(wrongArc.load()).rejects.toThrow();
    // The key check in key-slots.json reports a wrong passphrase as a KeyUnavailableError,
    // which the archive rethrows as is rather than wrapping it in "failed load()".
    await expect(wrongArc.clear()).rejects.toThrow(KeyUnavailableError);
    await expect(wrongArc.clear()).rejects.toThrow(/passphrase does not unlock/i);
    expect(existsSync(arcEncPath)).toBe(true);
    expect(await sha256(arcEncPath)).toBe(arcHash);

    const unloadedArc = new ConversationArchive(
      join(arcDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: rightArcEnc },
    );
    await expect(unloadedArc.clear()).rejects.toThrow(/before load\(\)/i);
    expect(existsSync(arcEncPath)).toBe(true);
    expect(await sha256(arcEncPath)).toBe(arcHash);

    // 2. MemoryStore(path, new HerStore(":memory:")) auto-resolves EncryptedStore when memory.enc exists
    const memDir = await makeTempDir("astra-mem-inmem-db-");
    const memEnc = new EncryptedStore({ dataDir: memDir, passphrase: "mem-inmem-pass" });
    const memSeed = new MemoryStore(join(memDir, "memory.json"), undefined, {
      encryptedStore: memEnc,
    });
    await memSeed.load();
    await memSeed.save({
      kind: "fact",
      text: "encrypted memory survives in-memory HerStore attachment",
      provenanceClass: "owner_direct",
    });

    const prevPass = process.env["ASTRA_NAVI_PASSPHRASE"];
    try {
      // With matching passphrase env, load() auto-resolves EncryptedStore even when db is HerStore(":memory:")
      process.env["ASTRA_NAVI_PASSPHRASE"] = "mem-inmem-pass";
      const inMemDb1 = new HerStore(":memory:");
      const memWithInMemDb = new MemoryStore(join(memDir, "memory.json"), inMemDb1);
      await memWithInMemDb.load();
      expect(memWithInMemDb.getEncryptedStore()).not.toBeNull();
      expect(memWithInMemDb.all()[0]?.text).toBe(
        "encrypted memory survives in-memory HerStore attachment",
      );
      await memWithInMemDb.save({
        kind: "fact",
        text: "second encrypted memory",
        provenanceClass: "owner_direct",
      });
      expect(existsSync(join(memDir, "memory.json"))).toBe(false);
      inMemDb1.close();

      // Without credentials, MemoryStore(path, new HerStore(":memory:")) fails closed and never writes memory.json
      delete process.env["ASTRA_NAVI_PASSPHRASE"];
      const inMemDb2 = new HerStore(":memory:");
      const memNoCreds = new MemoryStore(join(memDir, "memory.json"), inMemDb2);
      await expect(memNoCreds.load()).rejects.toThrow(KeyUnavailableError);
      await expect(
        memNoCreds.save({
          kind: "fact",
          text: "should never write plaintext",
          provenanceClass: "owner_direct",
        }),
      ).rejects.toThrow();
      expect(existsSync(join(memDir, "memory.json"))).toBe(false);
      inMemDb2.close();
    } finally {
      if (prevPass === undefined) {
        delete process.env["ASTRA_NAVI_PASSPHRASE"];
      } else {
        process.env["ASTRA_NAVI_PASSPHRASE"] = prevPass;
      }
    }
  });

  it("refuses symlinked her.db/her.db-wal/her.db-shm without calling keyring.setSecret and guards un-loaded ConversationArchive.clear() with HerStore", async () => {
    const sha256 = async (path: string) =>
      createHash("sha256").update(await readFile(path)).digest("hex");

    // 1. Seed an external sealed DB + sealed WAL in extDir
    const extDir = await makeTempDir("astra-sym-ext-");
    const extEnc = new EncryptedStore({ dataDir: extDir, passphrase: "victim-wal-passphrase" });
    const extDbPath = join(extDir, "her.db");
    const extDb = new HerStore(extDbPath, { encryptedStore: extEnc });
    extDb.ensureM2Tables();
    extDb.settle();
    extDb.run(
      "INSERT INTO turns (id, said, reply, meta) VALUES (1, ?, ?, ?)",
      extEnc.sealField("external sealed secret", "turn:said"),
      extEnc.sealField("external sealed reply", "turn:reply"),
      sealMeta(extEnc, "turns", [1], { at: "2026-12-03T06:30:00.000Z", outside: 0 }),
    );
    const extWalCopy = join(extDir, "sealed-copy.wal");
    copyFileSync(`${extDbPath}-wal`, extWalCopy);
    extDb.close();

    // 2. Symlinked her.db-wal pointing to external sealed WAL: detectExistingCiphertextSync must NOT follow symlink,
    //    and verifyKeyAccess() MUST refuse even with matching passphrase and with missing keyring key (setCalls === 0)
    const symWalDir = await makeTempDir("astra-sym-wal-");
    const localSchemaDb = new HerStore(join(symWalDir, "her.db"));
    localSchemaDb.ensureM2Tables();
    localSchemaDb.close();
    await symlink(extWalCopy, join(symWalDir, "her.db-wal"));

    expect(detectExistingCiphertextSync(symWalDir)).toEqual([]);
    const rightWalEnc = new EncryptedStore({ dataDir: symWalDir, passphrase: "victim-wal-passphrase" });
    expect(() => rightWalEnc.verifyKeyAccess()).toThrow(/Refused symlink WAL file "her\.db-wal"/);
    const wrongWalEnc = new EncryptedStore({ dataDir: symWalDir, passphrase: "wrong-wal-passphrase" });
    expect(() => wrongWalEnc.verifyKeyAccess()).toThrow(/Refused symlink WAL file "her\.db-wal"/);

    let walSetCalls = 0;
    const missingKeyWalEnc = new EncryptedStore({
      dataDir: symWalDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: {
        getSecret: () => null,
        setSecret: () => {
          walSetCalls += 1;
        },
      },
    });
    expect(() => missingKeyWalEnc.verifyKeyAccess()).toThrow(/Refused symlink WAL file "her\.db-wal"/);
    expect(walSetCalls).toBe(0);

    // 3. Symlinked her.db with missing keyring key throws symlink refusal WITHOUT calling keyring.setSecret (setCalls === 0)
    const symDbDir = await makeTempDir("astra-sym-db-");
    await symlink(extDbPath, join(symDbDir, "her.db"));
    expect(detectExistingCiphertextSync(symDbDir)).toEqual([]);

    let dbSetCalls = 0;
    const missingKeyDbEnc = new EncryptedStore({
      dataDir: symDbDir,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: {
        getSecret: () => null,
        setSecret: () => {
          dbSetCalls += 1;
        },
      },
    });
    expect(() => missingKeyDbEnc.verifyKeyAccess()).toThrow(
      /Refused symlink SQLite database "her\.db"/,
    );
    expect(dbSetCalls).toBe(0);
    await expect(missingKeyDbEnc.writeEncrypted("notes.enc", "should-not-set-key")).rejects.toThrow(
      /Refused symlink SQLite database "her\.db"/,
    );
    expect(dbSetCalls).toBe(0);

    // 4. Symlinked her.db-shm is also refused before WAL replay or keyring mutation
    const symShmDir = await makeTempDir("astra-sym-shm-");
    const shmSeedDb = new HerStore(join(symShmDir, "her.db"));
    shmSeedDb.ensureM2Tables();
    shmSeedDb.close();
    await symlink(extWalCopy, join(symShmDir, "her.db-shm"));
    expect(() =>
      new EncryptedStore({ dataDir: symShmDir, passphrase: "victim-wal-passphrase" }).verifyKeyAccess(),
    ).toThrow(/Refused symlink SHM file "her\.db-shm"/);

    // 5. ConversationArchive constructed WITH HerStore (this.store) refuses clear() before load() when conversations.enc exists,
    //    and succeeds once loaded (or when conversations.enc does not exist).
    const arcStoreDir = await makeTempDir("astra-arc-store-clear-");
    const arcEnc = new EncryptedStore({ dataDir: arcStoreDir, passphrase: "arc-store-pass" });
    const seedFileArc = new ConversationArchive(
      join(arcStoreDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      undefined,
      { encryptedStore: arcEnc },
    );
    await seedFileArc.load();
    await seedFileArc.add({
      at: "2026-12-03T06:35:00.000Z",
      said: "must survive unloaded clear with store",
      reply: "kept safe",
      outside: false,
    });
    const arcEncPath = join(arcStoreDir, "conversations.enc");
    const arcHash = await sha256(arcEncPath);

    const herDb = new HerStore(join(arcStoreDir, "her.db"), { encryptedStore: arcEnc });
    const unloadedWithStore = new ConversationArchive(
      join(arcStoreDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      herDb,
      { encryptedStore: arcEnc },
    );
    await expect(unloadedWithStore.clear()).rejects.toThrow(/before load\(\)/i);
    expect(existsSync(arcEncPath)).toBe(true);
    expect(await sha256(arcEncPath)).toBe(arcHash);

    // Without encryptedStore attached to an in-memory HerStore, clear() also refuses while conversations.enc exists
    const inMemDb = new HerStore(":memory:");
    const noEncWithStore = new ConversationArchive(
      join(arcStoreDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      inMemDb,
    );
    await expect(noEncWithStore.clear()).rejects.toThrow(/without an EncryptedStore/i);
    expect(existsSync(arcEncPath)).toBe(true);
    expect(await sha256(arcEncPath)).toBe(arcHash);
    inMemDb.close();

    // Once load() succeeds, clear() removes turns and conversations.enc cleanly
    await unloadedWithStore.load();
    await unloadedWithStore.clear();
    expect(existsSync(arcEncPath)).toBe(false);
    herDb.close();

    // Fresh HerStore without conversations.enc continues to allow clear()
    const freshStoreDir = await makeTempDir("astra-arc-store-fresh-");
    const freshEnc = new EncryptedStore({ dataDir: freshStoreDir, passphrase: "fresh-store-pass" });
    const freshHerDb = new HerStore(join(freshStoreDir, "her.db"), { encryptedStore: freshEnc });
    const freshWithStore = new ConversationArchive(
      join(freshStoreDir, "conversations.jsonl"),
      makeStubEmbedder(),
      50,
      freshHerDb,
      { encryptedStore: freshEnc },
    );
    await expect(freshWithStore.clear()).resolves.toBeUndefined();
    freshHerDb.close();
  });

  it("rotateKey() rolls back cleanly without split-brain on write failure, keyring failure, busy reader, and refuses symlinks", async () => {
    // 1. P3c: OS keyring + HerStore + MemoryStore rollback on 0o500 dataDir write failure
    const dirWriteFail = await makeTempDir("astra-rot-p3c-");
    const keyringMap = new Map<string, Buffer>();
    const oldKey = Buffer.alloc(32, 0x11);
    const newKey = Buffer.alloc(32, 0x22);
    const makeKeyringEnc = (failNextSetSecret = false) => {
      let setCalls = 0;
      return new EncryptedStore({
        dataDir: dirWriteFail,
        key: oldKey,
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
        keyring: {
          getSecret: (id) => keyringMap.get(id) ?? null,
          setSecret: (id, sec) => {
            setCalls += 1;
            if (failNextSetSecret && setCalls >= 1) {
              throw new Error("Simulated keyring write failure during rotation");
            }
            keyringMap.set(id, Buffer.from(sec));
          },
        },
      });
    };

    const encSeed = makeKeyringEnc(false);
    // Seed keyring entry directly so getSecret returns oldKey
    keyringMap.set(
      `astra-navi:encrypted-store:${dirWriteFail}`,
      Buffer.from(oldKey),
    );
    const db1 = new HerStore(join(dirWriteFail, "her.db"), { encryptedStore: encSeed });
    const mem1 = new MemoryStore(join(dirWriteFail, "memory.json"), db1, {
      encryptedStore: encSeed,
    });
    await mem1.load();
    await mem1.save({ kind: "fact", text: "P3C_ROLLBACK_CANARY_FACT_1", provenanceClass: "owner_direct" });
    const ep1 = new EpisodicGraph(db1);
    ep1.recordEpisode({
      kind: "contextual_event",
      contextBucket: "rot:test",
      activeApp: "editor",
      mode: "coding",
      summary: "P3C_ROLLBACK_EPISODE_1",
    });
    db1.vacuum({ strict: true });

    // 1a. Keyring setSecret failure after SQLite re-seal rolls back SQLite + .enc + memory state
    const encKeyFail = new EncryptedStore({
      dataDir: dirWriteFail,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
      keyring: {
        getSecret: () => Buffer.from(oldKey),
        setSecret: () => {
          throw new Error("Simulated keyring lock during rotation");
        },
      },
    });
    // Attach via HerStore check
    db1.close();
    await expect(encKeyFail.rotateKey(newKey)).rejects.toThrow(/keyring/i);
    expect((await readdir(dirWriteFail)).some((f) => f.endsWith(".tmp"))).toBe(false);

    // Verify oldKey still reads BOTH her.db and memory.enc, and newKey fails
    const checkOldAfterKeyFail = new EncryptedStore({ dataDir: dirWriteFail, key: oldKey });
    expect((await checkOldAfterKeyFail.readEncrypted("memory.enc")).toString("utf8")).toContain(
      "P3C_ROLLBACK_CANARY_FACT_1",
    );
    const dbCheckOld = new HerStore(join(dirWriteFail, "her.db"), {
      encryptedStore: checkOldAfterKeyFail,
    });
    expect(new EpisodicGraph(dbCheckOld).queryEpisodes({ query: "P3C_ROLLBACK_EPISODE_1" })).toHaveLength(
      1,
    );
    dbCheckOld.close();
    expect(() =>
      new HerStore(join(dirWriteFail, "her.db"), {
        encryptedStore: new EncryptedStore({ dataDir: dirWriteFail, key: newKey }),
      }),
    ).toThrow();

    // 1b. Read-only dataDir (0o500) write failure rolls back without mutating keyring or her.db
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      let mutSetSecretCalls = 0;
      const encPerm = new EncryptedStore({
        dataDir: dirWriteFail,
        secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
        keyring: {
          getSecret: () => Buffer.from(oldKey),
          setSecret: (id, sec) => {
            mutSetSecretCalls += 1;
            keyringMap.set(id, Buffer.from(sec));
          },
        },
      });
      await chmod(dirWriteFail, 0o500);
      try {
        await expect(encPerm.rotateKey(newKey)).rejects.toThrow();
      } finally {
        await chmod(dirWriteFail, 0o700);
      }
      expect(mutSetSecretCalls).toBe(0);
      expect((await readdir(dirWriteFail)).some((f) => f.endsWith(".tmp"))).toBe(false);
      const checkOldAfterChmod = new EncryptedStore({ dataDir: dirWriteFail, key: oldKey });
      expect((await checkOldAfterChmod.readEncrypted("memory.enc")).toString("utf8")).toContain(
        "P3C_ROLLBACK_CANARY_FACT_1",
      );
      const dbAfterChmod = new HerStore(join(dirWriteFail, "her.db"), {
        encryptedStore: checkOldAfterChmod,
      });
      expect(
        new EpisodicGraph(dbAfterChmod).queryEpisodes({ query: "P3C_ROLLBACK_EPISODE_1" }),
      ).toHaveLength(1);
      dbAfterChmod.close();
    }

    // 2. rot-busy: Concurrent readOnly reader holding BEGIN blocks rotateKey() cleanly with rollback
    const dirBusy = await makeTempDir("astra-rot-busy-");
    const busyOldEnc = new EncryptedStore({ dataDir: dirBusy, passphrase: "busy-old-passphrase" });
    const busyDbPath = join(dirBusy, "her.db");
    const busyDb = new HerStore(busyDbPath, { encryptedStore: busyOldEnc });
    const busyMem = new MemoryStore(join(dirBusy, "memory.json"), busyDb, {
      encryptedStore: busyOldEnc,
    });
    await busyMem.load();
    await busyMem.save({ kind: "fact", text: "ROT_BUSY_CANARY_FACT", provenanceClass: "owner_direct" });
    busyDb.vacuum({ strict: true });

    const reader = new DatabaseSync(busyDbPath, { readOnly: true });
    reader.exec("BEGIN; SELECT COUNT(*) FROM memory_facts;");
    try {
      await expect(busyOldEnc.rotateKey("busy-new-passphrase")).rejects.toThrow(/busy reader/i);
    } finally {
      reader.exec("ROLLBACK;");
      reader.close();
    }
    expect((await readdir(dirBusy)).some((f) => f.endsWith(".tmp"))).toBe(false);
    busyDb.close();

    const verifyBusyOld = new EncryptedStore({ dataDir: dirBusy, passphrase: "busy-old-passphrase" });
    expect((await verifyBusyOld.readEncrypted("memory.enc")).toString("utf8")).toContain(
      "ROT_BUSY_CANARY_FACT",
    );
    const verifyBusyNew = new EncryptedStore({ dataDir: dirBusy, passphrase: "busy-new-passphrase" });
    await expect(verifyBusyNew.readEncrypted("memory.enc")).rejects.toThrow();

    // 3. P2a-rot: Symlinked pre-migration.*.enc in dataDir is refused by rotateKey()
    if (process.platform !== "win32") {
      const symTarget = join(dirBusy, "outside.txt");
      await writeFile(symTarget, "not-an-envelope", "utf8");
      await symlink(symTarget, join(dirBusy, "pre-migration.evil.enc"));
      await expect(verifyBusyOld.rotateKey("busy-new-passphrase-2")).rejects.toThrow(
        /Refused symlink/i,
      );
    }
    // About 1.8 s of the 2.3 s this takes here is the busy-reader step (2.), not key derivation:
    // its strict vacuum waits out SQLite's busy_timeout (WRITE_WAIT_MS, 2 s, in store.ts) on the
    // read transaction held above, then rotateKey() refuses. It took 5.5 s on a loaded CI runner,
    // past Linux's 5 s default (job 152755371186). 20 s still fails a hang.
  }, testLimit(20_000));
});

function dirnamePlaceholder(filePath: string): string {
  return join(filePath, "..");
}

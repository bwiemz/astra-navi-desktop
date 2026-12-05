import { createHash } from "node:crypto";
import { copyFileSync, existsSync, statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  EncryptedStore,
  KEY_SLOTS_FILE,
  KeyUnavailableError,
  type KeyringSecretBackend,
} from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { LocalApiServer } from "../src/core/localApiServer.ts";
import { createMcpServer } from "../src/core/mcpServer.ts";
import { importMemoryBundle } from "../src/core/memoryExport.ts";
import { lookupKey, sealMeta } from "../src/core/sealedColumns.ts";
import { HerStore } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  createElectronSafeStorageKeyring,
  probeElectronSafeStorage,
  type ElectronSafeStorageLike,
} from "../src/main/safeStorageKeyring.ts";

const tempDirs: string[] = [];
const closers: (() => Promise<void>)[] = [];

async function makeTempDir(prefix = "astra-m2-wire-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeStatefulSafeStorage(): {
  safeStorage: ElectronSafeStorageLike;
  setLocked: (locked: boolean) => void;
} {
  let locked = false;
  const prefix = Buffer.from("SAFE-MOCK:", "utf8");
  return {
    setLocked(next: boolean) {
      locked = next;
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptString: (plainText: string) => {
        if (locked) throw new Error("Keyring locked");
        return Buffer.concat([prefix, Buffer.from(Buffer.from(plainText, "utf8").toString("hex"), "utf8")]);
      },
      decryptString: (encrypted: Buffer) => {
        if (locked) throw new Error("Keyring locked");
        if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
          throw new Error("Decryption failed");
        }
        return Buffer.from(encrypted.subarray(prefix.length).toString("utf8"), "hex").toString("utf8");
      },
    },
  };
}

afterEach(async () => {
  while (closers.length > 0) {
    const closeFn = closers.pop();
    if (closeFn) await closeFn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("M2.1 Store & Entry-Point EncryptedStore Wiring (F10)", () => {
  it("wires EncryptedStore + safeStorage keyring across AstraDaemon (HerStore, MemoryStore, ConversationArchive, memory.export) and fails closed on locked/missing keyring", async () => {
    const root = await makeTempDir();
    const dataDir = join(root, "data");
    const wsDir = join(root, "workspace");
    const keystoreDir = join(root, "userData", "keystore");
    const { safeStorage, setLocked } = makeStatefulSafeStorage();

    const makeDaemon = () =>
      new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: wsDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        keyring: createElectronSafeStorageKeyring(safeStorage, keystoreDir, { platform: "linux" }),
        secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
      });

    const d1 = makeDaemon();
    closers.push(() => d1.stop());
    await d1.start();

    const enc = d1.getEncryptedStore();
    expect(enc).not.toBeNull();
    expect(d1.getStore()?.getEncryptedStore()).toBe(enc);
    expect(d1.getMemoryStore()?.getEncryptedStore()).toBe(enc);

    const canaryFact = "canary-m21-secret-zfs-pool-obsidian";
    await d1.getMemoryStore()?.save({
      kind: "fact",
      text: canaryFact,
      provenanceClass: "owner_direct",
    });
    const epId = d1.getEpisodicGraph()?.recordEpisode({
      kind: "contextual_event",
      contextBucket: "m21-test",
      activeApp: "kate",
      mode: "coding",
      summary: "canary-m21-episode-summary-alpha",
    });
    expect(typeof epId).toBe("number");
    await d1.getArchive()?.add({
      at: "2026-12-03T05:00:00.000Z",
      said: "canary-m21-user-question",
      reply: "canary-m21-assistant-answer",
      outside: false,
    });

    const exportHandler = d1.getRegisteredRpcHandler("memory.export");
    expect(exportHandler).toBeDefined();
    const exported = (await exportHandler?.(
      { format: "jsonld" },
      { emitEvent: () => undefined, principal: "local-user" },
    )) as { memories?: { text?: string }[] };
    expect(exported.memories?.some((m) => m.text === canaryFact)).toBe(true);

    d1.getStore()?.settle();
    await d1.stop();

    // Verify no sibling .memory.key and no plaintext canary inside memory.enc or her.db
    expect(existsSync(join(dataDir, ".memory.key"))).toBe(false);
    expect(existsSync(join(dataDir, "memory.enc"))).toBe(true);
    expect(existsSync(join(dataDir, "memory.json"))).toBe(false);

    const rawMemEnc = await readFile(join(dataDir, "memory.enc"), "utf8");
    expect(rawMemEnc).not.toContain(canaryFact);
    const rawDb = await readFile(join(dataDir, "her.db"));
    expect(rawDb.includes(Buffer.from(canaryFact, "utf8"))).toBe(false);
    expect(rawDb.includes(Buffer.from("canary-m21-episode-summary-alpha", "utf8"))).toBe(false);
    expect(rawDb.includes(Buffer.from("canary-m21-user-question", "utf8"))).toBe(false);

    // Locked keyring -> AstraDaemon.start() fails closed with KeyUnavailableError
    setLocked(true);
    const dLocked = makeDaemon();
    closers.push(() => dLocked.stop());
    await expect(dLocked.start()).rejects.toMatchObject({
      code: "KEY_UNAVAILABLE",
      reason: "keyring_locked",
      ciphertextDetected: true,
    });

    // Empty keyring (missing key for existing ciphertext) -> must NOT call setSecret or overwrite
    setLocked(false);
    let setSecretCalls = 0;
    const emptyRing: KeyringSecretBackend = {
      getSecret: () => null,
      setSecret: () => {
        setSecretCalls += 1;
      },
    };
    const dMissing = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: wsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: emptyRing,
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
    });
    closers.push(() => dMissing.stop());
    await expect(dMissing.start()).rejects.toMatchObject({
      code: "KEY_UNAVAILABLE",
      reason: "key_missing_for_existing_ciphertext",
      ciphertextDetected: true,
    });
    expect(setSecretCalls).toBe(0);

    // Unlocking safeStorage restores full access to prior facts, episodes, and turns
    const dUnlocked = makeDaemon();
    closers.push(() => dUnlocked.stop());
    await dUnlocked.start();
    expect(dUnlocked.getMemoryStore()?.all().some((m) => m.text === canaryFact)).toBe(true);
    expect(dUnlocked.getArchive()?.latest(1)[0]?.reply).toBe("canary-m21-assistant-answer");
    expect(dUnlocked.getEpisodicGraph()?.getEpisode(epId ?? -1)?.summary).toBe(
      "canary-m21-episode-summary-alpha",
    );
    await dUnlocked.stop();
  });

  it("wires EncryptedStore into standalone LocalApiServer and McpServer and fails closed on missing/locked keyring", async () => {
    const root = await makeTempDir("astra-m2-servers-");
    const dataDir = join(root, "data");
    const keystoreDir = join(root, "keystore");
    const { safeStorage, setLocked } = makeStatefulSafeStorage();

    // Seed encrypted data via AstraDaemon
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: root,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: createElectronSafeStorageKeyring(safeStorage, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    closers.push(() => daemon.stop());
    await daemon.start();
    await daemon.getMemoryStore()?.save({
      kind: "fact",
      text: "Server encrypted memory fact cobalt-42",
      provenanceClass: "owner_direct",
    });
    daemon.getStore()?.settle();
    await daemon.stop();

    // LocalApiServer loads encrypted store cleanly when unlocked
    const apiToken = "local-api-enc-token";
    const api = new LocalApiServer({
      bearerToken: apiToken,
      dataDir,
      keyring: createElectronSafeStorageKeyring(safeStorage, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    closers.push(() => api.stop());
    await api.start();
    const apiRes = await fetch(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiToken}`,
      },
      body: JSON.stringify({ query: "cobalt-42", limit: 5 }),
    });
    expect(apiRes.status).toBe(200);
    const apiJson = (await apiRes.json()) as { results?: { text?: string }[] };
    expect(apiJson.results?.some((r) => r.text?.includes("cobalt-42"))).toBe(true);
    await api.stop();

    // McpServer loads encrypted store cleanly when unlocked
    const mcpToken = "mcp-enc-token";
    const mcp = await createMcpServer({
      dataDir,
      bearerToken: mcpToken,
      keyring: createElectronSafeStorageKeyring(safeStorage, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    closers.push(() => mcp.close());
    const initRes = await fetch(mcp.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id") ?? "";
    const callRes = await fetch(mcp.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${mcpToken}`,
        "Mcp-Session-Id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "cobalt-42", limit: 5 } },
      }),
    });
    expect(callRes.status).toBe(200);
    expect(await callRes.text()).toContain("cobalt-42");
    await mcp.close();

    // Locked keyring fails closed for both LocalApiServer and McpServer
    setLocked(true);
    const lockedApi = new LocalApiServer({
      bearerToken: apiToken,
      dataDir,
      keyring: createElectronSafeStorageKeyring(safeStorage, keystoreDir, { platform: "linux" }),
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    await expect(lockedApi.start()).rejects.toThrow(KeyUnavailableError);

    await expect(
      createMcpServer({
        dataDir,
        bearerToken: mcpToken,
        keyring: createElectronSafeStorageKeyring(safeStorage, keystoreDir, { platform: "linux" }),
        secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
      }),
    ).rejects.toThrow(KeyUnavailableError);

    expect(existsSync(join(dataDir, ".memory.key"))).toBe(false);
  });

  it("fails closed on sealed her.db-only wrong passphrase across AstraDaemon, LocalApiServer, and McpServer without mutating dataDir, and rejects whitespace-only daemon passphrase", async () => {
    const sha256 = async (path: string) =>
      createHash("sha256").update(await readFile(path)).digest("hex");

    const dir = await makeTempDir("astra-sealed-db-only-");
    const dbPath = join(dir, "her.db");
    const rightEnc = new EncryptedStore({ dataDir: dir, passphrase: "right-db-only-pass" });
    const seedDb = new HerStore(dbPath, { encryptedStore: rightEnc });
    new EpisodicGraph(seedDb).recordEpisode({
      kind: "contextual_event",
      contextBucket: "test",
      activeApp: "kate",
      mode: "coding",
      summary: "sealed-her-db-only-episode",
    });
    seedDb.close();

    expect(existsSync(join(dir, "memory.enc"))).toBe(false);
    const filesBefore = (await readdir(dir)).sort();
    // key-slots.json holds the passphrase-wrapped data key the database is sealed with.
    expect(filesBefore).toEqual(["her.db", KEY_SLOTS_FILE]);
    const hashBefore = await sha256(dbPath);
    const slotsHashBefore = await sha256(join(dir, KEY_SLOTS_FILE));

    // 1. AstraDaemon with wrong passphrase must fail BEFORE creating config.json, startup-state.json, or WAL/SHM
    const dWrong = new AstraDaemon({
      dataDirOverride: dir,
      workspaceDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "wrong-db-only-pass",
    });
    await expect(dWrong.start()).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual(filesBefore);
    expect(await sha256(dbPath)).toBe(hashBefore);
    expect(await sha256(join(dir, KEY_SLOTS_FILE))).toBe(slotsHashBefore);

    // 2. LocalApiServer with wrong passphrase must fail closed
    const apiWrong = new LocalApiServer({
      bearerToken: "tok",
      dataDir: dir,
      passphrase: "wrong-db-only-pass",
    });
    await expect(apiWrong.start()).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual(filesBefore);
    expect(await sha256(dbPath)).toBe(hashBefore);
    expect(await sha256(join(dir, KEY_SLOTS_FILE))).toBe(slotsHashBefore);

    // 3. McpServer with wrong passphrase must fail closed
    await expect(
      createMcpServer({
        bearerToken: "tok",
        dataDir: dir,
        passphrase: "wrong-db-only-pass",
      }),
    ).rejects.toThrow();
    expect((await readdir(dir)).sort()).toEqual(filesBefore);
    expect(await sha256(dbPath)).toBe(hashBefore);
    expect(await sha256(join(dir, KEY_SLOTS_FILE))).toBe(slotsHashBefore);

    // 4. AstraDaemon with whitespace-only passphrase fails closed
    const freshDir = await makeTempDir("astra-ws-daemon-");
    const dSpace = new AstraDaemon({
      dataDirOverride: freshDir,
      workspaceDirOverride: freshDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "   ",
    });
    await expect(dSpace.start()).rejects.toThrow(KeyUnavailableError);
    expect(await readdir(freshDir)).toEqual([]);
  });

  it("encrypts fresh importMemoryBundle() targets into memory.enc + sealed her.db and fails closed when credentials are unavailable", async () => {
    const freshEncryptedDir = await makeTempDir("astra-imp-enc-");
    const bundle = {
      schema: "astra.memory.v1",
      "@context": "https://schema.org",
      memories: [
        {
          id: "imp-secret-1",
          kind: "fact",
          text: "fresh-import-secret-payload-xyz",
          provenanceClass: "owner_direct",
        },
      ],
    };

    // With Vitest ASTRA_NAVI_PASSPHRASE active, fresh import writes memory.enc + sealed her.db (never memory.json)
    const imported = await importMemoryBundle({ dataDir: freshEncryptedDir, bundle });
    expect(imported.importedMemories).toBe(1);
    const entries = await readdir(freshEncryptedDir);
    expect(entries).toContain("memory.enc");
    expect(entries).not.toContain("memory.json");
    expect(entries).not.toContain(".memory.key");
    const rawMemEnc = await readFile(join(freshEncryptedDir, "memory.enc"), "utf8");
    expect(rawMemEnc).not.toContain("fresh-import-secret-payload-xyz");
    const rawDb = await readFile(join(freshEncryptedDir, "her.db"));
    expect(rawDb.includes(Buffer.from("fresh-import-secret-payload-xyz", "utf8"))).toBe(false);

    // Without credentials (no usable keyring and no ASTRA_NAVI_PASSPHRASE), importMemoryBundle
    // fails closed before touching disk. (A set passphrase is a credential: it wins over an
    // unusable keyring, so it is cleared here.)
    const noCredsDir = await makeTempDir("astra-imp-nocreds-");
    const prevPass = process.env["ASTRA_NAVI_PASSPHRASE"];
    delete process.env["ASTRA_NAVI_PASSPHRASE"];
    try {
      await expect(
        importMemoryBundle({
          dataDir: noCredsDir,
          bundle,
          secretBackend: {
            platform: "linux",
            safeStorageAvailable: false,
            hasSecretService: false,
          },
        }),
      ).rejects.toThrow(KeyUnavailableError);
    } finally {
      if (prevPass !== undefined) process.env["ASTRA_NAVI_PASSPHRASE"] = prevPass;
    }
    expect(await readdir(noCredsDir)).toEqual([]);
  });

  it("fails closed in AstraDaemon.start() on uncheckpointed overflow-page her.db-wal without mutating dataDir or creating her.db-shm", async () => {
    const srcDir = await makeTempDir("astra-daemon-wal-src-");
    const dataDir = await makeTempDir("astra-daemon-wal-target-");
    const rightEnc = new EncryptedStore({ dataDir: srcDir, passphrase: "daemon-wal-ovf-pass" });
    const srcDbPath = join(srcDir, "her.db");
    const srcDb = new HerStore(srcDbPath, { encryptedStore: rightEnc });
    srcDb.ensureM2Tables();
    srcDb.settle();

    srcDb.run(
      `INSERT INTO connector_items (id, source_kind, source_uri, title, text, tags_json, metadata_json, meta)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      "conn-daemon-ovf",
      lookupKey(rightEnc, "connector-kind", "email"),
      rightEnc.sealField("imap://daemon/1", "conn:conn-daemon-ovf:source_uri"),
      rightEnc.sealField("Overflow", "conn:conn-daemon-ovf:title"),
      rightEnc.sealField("daemon-wal-ovf-".repeat(220), "conn:conn-daemon-ovf:text"),
      rightEnc.sealField("[]", "conn:conn-daemon-ovf:tags"),
      rightEnc.sealField("{}", "conn:conn-daemon-ovf:metadata"),
      sealMeta(rightEnc, "connector_items", ["conn-daemon-ovf"], {
        sourceKind: "email",
        timestamp: "2026-12-03T06:20:00.000Z",
        provenanceClass: "imported",
      }),
    );
    expect(statSync(`${srcDbPath}-wal`).size).toBeGreaterThan(0);
    copyFileSync(srcDbPath, join(dataDir, "her.db"));
    copyFileSync(`${srcDbPath}-wal`, join(dataDir, "her.db-wal"));
    srcDb.close();

    // Missing keyring key -> AstraDaemon fails closed with 0 setSecret calls and 0 new files
    let setSecretCalls = 0;
    const dMissing = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: {
        getSecret: () => null,
        setSecret: () => {
          setSecretCalls += 1;
        },
      },
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
    });
    await expect(dMissing.start()).rejects.toMatchObject({
      code: "KEY_UNAVAILABLE",
      reason: "key_missing_for_existing_ciphertext",
      ciphertextDetected: true,
    });
    expect(setSecretCalls).toBe(0);
    expect((await readdir(dataDir)).sort()).toEqual(["her.db", "her.db-wal"]);

    // Wrong passphrase -> AstraDaemon fails closed without creating config.json, startup-state.json, or her.db-shm
    const dWrong = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "wrong-daemon-wal-pass",
    });
    await expect(dWrong.start()).rejects.toThrow();
    expect((await readdir(dataDir)).sort()).toEqual(["her.db", "her.db-wal"]);
  });

  it("prefers open store/memory EncryptedStore over mismatched deps.encryptedStore in registerMemorySubsystem memory.export and exportMemoryBundle", async () => {
    const root = await makeTempDir("astra-export-prec-");
    const dataDir = join(root, "data");
    const wsDir = join(root, "workspace");

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: wsDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "daemon-real-passphrase",
    });
    closers.push(() => daemon.stop());

    const mismatchedEncryptedStore = new EncryptedStore({
      dataDir,
      passphrase: "wrong-deps-passphrase",
    });

    const { registerMemorySubsystem, exportMemoryBundle } = await import(
      "../src/core/memoryExport.ts"
    );
    registerMemorySubsystem(daemon, { encryptedStore: mismatchedEncryptedStore });
    await daemon.start();

    const mem = daemon.getMemoryStore();
    const store = daemon.getStore();
    expect(mem).not.toBeNull();
    expect(store).not.toBeNull();
    if (!mem || !store) return;

    await mem.save({
      kind: "fact",
      text: "Precedence fact encrypted with daemon real passphrase",
      provenanceClass: "owner_direct",
    });

    const exportHandler = daemon.getRegisteredRpcHandler("memory.export");
    expect(exportHandler).toBeDefined();
    const rpcBundle = (await exportHandler?.(
      { format: "jsonld" },
      { emitEvent: () => undefined, principal: "local-user" },
    )) as { memories?: { text?: string }[] };
    expect(
      rpcBundle.memories?.some((m) => m.text?.includes("Precedence fact encrypted with daemon")),
    ).toBe(true);

    const directBundle = (await exportMemoryBundle({
      dataDir,
      format: "jsonld",
      store,
      memoryStore: mem,
      encryptedStore: mismatchedEncryptedStore,
    })) as { memories?: { text?: string }[] };
    expect(
      directBundle.memories?.some((m) => m.text?.includes("Precedence fact encrypted with daemon")),
    ).toBe(true);

    await daemon.stop();
  });
});

import type * as NodeCrypto from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Counts every real scrypt call made anywhere in the process (not a counter kept by the code
 * under test), across repeated passphrase-mode sessions driven through `AstraDaemon`.
 */
const kdf = vi.hoisted(() => ({ calls: 0 }));
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>();
  const scryptSync: typeof actual.scryptSync = (...args: Parameters<typeof actual.scryptSync>) => {
    kdf.calls += 1;
    return actual.scryptSync(...args);
  };
  return { ...actual, default: { ...actual, scryptSync }, scryptSync };
});

const { AstraDaemon } = await import("../src/daemon/runtime.ts");
const { EncryptedStore, KEY_SLOTS_FILE } = await import("../src/core/encryptedStore.ts");
const { MemoryStore } = await import("../src/core/memory.ts");
const { HerStore } = await import("../src/core/store.ts");

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const PASSPHRASE = "kdf-count-passphrase";

/** One session: start, write a memory and a turn, search, stop. Returns the scrypt calls made. */
async function session(dataDir: string, workspace: string, n: number): Promise<number> {
  const before = kdf.calls;
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: PASSPHRASE,
  });
  await daemon.start();
  try {
    await daemon.getMemoryStore()?.save({ kind: "fact", text: `Session ${n} fact` });
    await daemon.getArchive()?.add({
      at: new Date(Date.UTC(2026, 10, 1, 0, n)).toISOString(),
      said: `Session ${n} turn`,
      reply: "ok",
      outside: false,
    });
    await daemon.getArchive()?.search("session");
    expect(daemon.getMemoryStore()?.all()).toHaveLength(n);
  } finally {
    await daemon.stop();
  }
  return kdf.calls - before;
}

describe("Passphrase mode key derivation cost", () => {
  it("costs one scrypt per session, however many sessions and writes came before", async () => {
    const dataDir = await makeTempDir("astra-kdf-sessions-");
    const workspace = await makeTempDir("astra-kdf-sessions-ws-");
    const perSession: number[] = [];
    for (let n = 1; n <= 20; n += 1) perSession.push(await session(dataDir, workspace, n));
    // The first session also wraps the new data key once.
    expect(perSession[0]).toBeLessThanOrEqual(2);
    expect(perSession.slice(1)).toEqual(Array.from({ length: 19 }, () => 1));
  }, 60_000);

  it("re-seals a passphrase store from before key slots once, then costs one scrypt per session", async () => {
    const dataDir = await makeTempDir("astra-kdf-legacy-");
    const workspace = await makeTempDir("astra-kdf-legacy-ws-");

    // Build the old layout: every envelope sealed with its own scrypt salt from the passphrase,
    // and no key-slots.json (rotateKey(passphrase) is the per-envelope scrypt path).
    const seedEnc = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
    const seedDb = new HerStore(join(dataDir, "her.db"), { encryptedStore: seedEnc });
    const seedMemory = new MemoryStore(join(dataDir, "memory.json"), seedDb, {
      encryptedStore: seedEnc,
    });
    await seedMemory.load();
    for (let i = 0; i < 5; i += 1) {
      await seedMemory.save({ kind: "fact", text: `Legacy fact ${i}` });
    }
    await seedEnc.rotateKey(PASSPHRASE, { store: seedDb });
    seedDb.close();
    await rm(join(dataDir, KEY_SLOTS_FILE));

    const legacy = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
    legacy.verifyKeyAccess();
    expect(legacy.getStagingKeyMaterial().mode).toBe("passphrase");

    const first = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: PASSPHRASE,
    });
    await first.start();
    expect(first.getMemoryStore()?.all()).toHaveLength(5);
    await first.stop();

    const perSession: number[] = [];
    for (let n = 6; n <= 15; n += 1) perSession.push(await session(dataDir, workspace, n));
    expect(perSession).toEqual(Array.from({ length: 10 }, () => 1));
  }, 60_000);
});

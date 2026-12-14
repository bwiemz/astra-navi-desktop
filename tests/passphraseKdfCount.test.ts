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
const { EncryptedStore, KEY_SLOTS_FILE, getScryptInvocationCount } =
  await import("../src/core/encryptedStore.ts");
const { MemoryStore } = await import("../src/core/memory.ts");
const { HerStore } = await import("../src/core/store.ts");
const { SealedDocument } = await import("../src/core/sealedFile.ts");

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** The daemon of the session under way: left open when a test times out mid-session. */
let openDaemon: InstanceType<typeof AstraDaemon> | null = null;

afterEach(async () => {
  // A test that timed out mid-session still holds her.db; its folder can't be removed (EBUSY
  // on Windows) until that daemon has stopped.
  const left = openDaemon;
  openDaemon = null;
  try {
    await left?.stop();
  } finally {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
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
  openDaemon = daemon;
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
    if (openDaemon === daemon) openDaemon = null;
  }
  return kdf.calls - before;
}

describe("Passphrase mode key derivation cost", () => {
  it("costs one scrypt per session, however many sessions and writes came before", async ({
    signal,
  }) => {
    const dataDir = await makeTempDir("astra-kdf-sessions-");
    const workspace = await makeTempDir("astra-kdf-sessions-ws-");
    const perSession: number[] = [];
    // Once timed out, no session is started in a folder being removed.
    for (let n = 1; n <= 20 && !signal.aborted; n += 1) {
      perSession.push(await session(dataDir, workspace, n));
    }
    // The first session also wraps the new data key once.
    expect(perSession[0]).toBeLessThanOrEqual(2);
    expect(perSession.slice(1)).toEqual(Array.from({ length: 19 }, () => 1));
    // 120 s: 20 daemon sessions, each a start and a stop with her.db and sealed files written. On
    // Windows CI this took 18.8-34.0 s in five passing runs; each session is about 1-2.6 s. The two
    // runs that failed at 60 s (49276068677, 49276762869) each met two runner stalls of 14-20 s, in
    // which every file running beside it slowed by 15-36 s while the shard's median did not move.
  }, 120_000);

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

  it("seals and opens a thousand fields, her.db rows and files on the one scrypt of the session", async () => {
    const dataDir = await makeTempDir("astra-kdf-thousand-");
    const workspace = await makeTempDir("astra-kdf-thousand-ws-");
    // The first session makes the store and wraps its data key.
    await session(dataDir, workspace, 1);

    const counted = getScryptInvocationCount();
    const calls = kdf.calls;
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: workspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: PASSPHRASE,
    });
    await daemon.start();
    try {
      const enc = daemon.getEncryptedStore();
      const actions = daemon.getActionLog();
      const audit = daemon.getSafetyHandle()?.costAudit;
      if (!enc || !actions || !audit) throw new Error("The daemon did not start its stores.");
      expect(enc.getStagingKeyMaterial().mode).not.toBe("passphrase");
      const afterStart = kdf.calls;
      const N = 1000;

      // Fields.
      for (let i = 0; i < N; i += 1) {
        const sealed = enc.sealField(`field ${i}`, `kdf-test:${i}`);
        expect(enc.openSealedField(sealed, `kdf-test:${i}`)).toBe(`field ${i}`);
      }

      // her.db columns: action records and cost-audit records, read back and their chains checked.
      for (let i = 0; i < N; i += 1) {
        actions.add({
          at: new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString(),
          tool: `kdf_tool_${i}`,
          detail: `detail ${i}`,
          outcome: "done",
          asked: false,
          by: "her",
        });
        audit.record({
          taskId: "kdf",
          kind: "content_seen",
          sourceKind: "file",
          seenContentHash: `${i}`.padStart(64, "0"),
          seenSummary: `file:kdf-${i}.txt`,
          disclosedTargets: [`peer-${i}`],
        });
      }
      expect(actions.query({ toolPrefix: "kdf_tool_", limit: N })).toHaveLength(N);
      expect(actions.verifyChain().ok).toBe(true);
      const seen = audit.query({ taskId: "kdf", limit: N });
      expect(seen).toHaveLength(N);
      expect(seen[0]?.seenSummary).toBe(`file:kdf-${N - 1}.txt`);
      expect(audit.verifyChain().ok).toBe(true);

      // Files: a sealed document written and read back, and a sealed log of records.
      const doc = new SealedDocument(join(dataDir, "kdf-doc.json"), enc);
      for (let i = 0; i < N; i += 1) {
        await doc.write(`document ${i}`);
        expect(await doc.read()).toBe(`document ${i}`);
      }
      const traces = daemon.getTraceFile();
      for (let i = 0; i < N; i += 1) {
        traces.append({
          at: new Date().toISOString(),
          kind: "user",
          said: `trace ${i}`,
        } as unknown as Parameters<typeof traces.append>[0]);
      }
      await traces.whenWritten();
      expect(await traces.readAll()).toHaveLength(N);

      expect(kdf.calls - afterStart, "no scrypt per sealed value").toBe(0);
    } finally {
      await daemon.stop();
    }
    expect(getScryptInvocationCount() - counted).toBeLessThanOrEqual(1);
    expect(kdf.calls - calls).toBeLessThanOrEqual(1);
  }, 180_000);

  it("writes new files to a store from before key slots on one scrypt, not one per file", async () => {
    const dataDir = await makeTempDir("astra-kdf-legacy-writes-");
    // The old layout: data sealed straight from the passphrase, no key-slots.json.
    const seed = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
    seed.writeEncryptedSync("seed.enc", Buffer.from("seed"));
    await seed.rotateKey(PASSPHRASE);
    await rm(join(dataDir, KEY_SLOTS_FILE));

    // Opened without the daemon's upgrade, as a script or a second reader would.
    const legacy = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
    legacy.verifyKeyAccess();
    expect(legacy.getStagingKeyMaterial().mode).toBe("passphrase");
    const before = kdf.calls;
    for (let i = 0; i < 25; i += 1) {
      legacy.writeEncryptedSync(`new-${i}.enc`, Buffer.from(`new ${i}`));
      await new SealedDocument(join(dataDir, `doc-${i}.json`), legacy).write(`doc ${i}`);
      legacy.seal(`vector ${i}`, "vector");
    }
    expect(kdf.calls - before).toBeLessThanOrEqual(1);
    for (let i = 0; i < 25; i += 1) {
      expect(legacy.readEncryptedSync(`new-${i}.enc`).toString("utf8")).toBe(`new ${i}`);
      expect(await new SealedDocument(join(dataDir, `doc-${i}.json`), legacy).read()).toBe(
        `doc ${i}`,
      );
    }
    expect(kdf.calls - before).toBeLessThanOrEqual(1);
  }, 60_000);
});

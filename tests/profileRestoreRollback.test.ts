import type * as NodeFsPromises from "node:fs/promises";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { historyFile } from "../src/core/paths.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  ProfileRestoreRollbackError,
} from "../src/core/profileBackup.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { SNAPSHOT_KEY_FILE } from "../src/core/snapshotVault.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * The one file whose move is made to fail, as a full disk or a lost permission would; and
 * one whose move back out of the snapshot folder fails, while the restore is being undone.
 */
const { failing } = vi.hoisted(() => ({
  failing: { name: null as string | null, back: null as string | null, hits: 0 },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const rename: typeof actual.rename = (from, to) => {
    if (failing.name !== null && String(from).endsWith(`/${failing.name}`)) {
      failing.hits += 1;
      return Promise.reject(new Error(`Simulated failure moving "${failing.name}".`));
    }
    if (
      failing.back !== null &&
      String(from).includes("/pre-restore-backups/") &&
      String(from).endsWith(`/${failing.back}`)
    ) {
      return Promise.reject(new Error(`Simulated failure moving "${failing.back}" back.`));
    }
    return actual.rename(from, to);
  };
  return { ...actual, default: { ...actual, rename }, rename };
});

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const PASSPHRASE = "restore-rollback-pass";

const dirs: string[] = [];

afterEach(async () => {
  failing.name = null;
  failing.back = null;
  failing.hits = 0;
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function memoryKeyring(): KeyringSecretBackend {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

async function runOnce(dir: string, keyring: KeyringSecretBackend, note: string): Promise<void> {
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    workspaceDirOverride: join(dir, "..", `workspace-of-${basename(dir)}`),
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring,
    secretBackend: PROBE,
  });
  await daemon.start();
  await daemon.getMemoryStore()?.save({ kind: "fact", text: note });
  await daemon.stop();
}

async function filesOf(dir: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isFile()) files.set(entry.name, await readFile(join(dir, entry.name)));
  }
  return files;
}

/** A backup of one profile, and another profile (in `dirB`) that it is restored over. */
async function twoProfiles(): Promise<{ archive: string; dirB: string; encB: EncryptedStore }> {
  const root = await mkdtemp(join(tmpdir(), "astra-restore-rollback-"));
  dirs.push(root);
  const dirA = join(root, "machine-a");
  const dirB = join(root, "machine-b");
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  const keyringA = memoryKeyring();
  const keyringB = memoryKeyring();

  await runOnce(dirA, keyringA, "A note from the backup.");
  const archive = join(root, "profile.anprof");
  await exportProfileBackup(dirA, archive, {
    passphrase: PASSPHRASE,
    encryptedStore: new EncryptedStore({
      dataDir: dirA,
      keyring: keyringA,
      secretBackend: PROBE,
    }),
  });

  await runOnce(dirB, keyringB, "A note of the profile that is here.");
  const encB = new EncryptedStore({ dataDir: dirB, keyring: keyringB, secretBackend: PROBE });
  return { archive, dirB, encB };
}

describe("A restore that fails while the old profile's files are being taken out", () => {
  it("puts every file back as it was: the ones it replaced, removed and moved", async () => {
    const { archive, dirB, encB } = await twoProfiles();
    // Not in the backup: a profile state file (removed, with a copy kept), and two sealed
    // files of no backup (moved into the snapshot). The second of those cannot be moved.
    await new SealedDocument(historyFile(dirB), encB).write('[{"type":"user","text":"Here."}]');
    await writeFile(join(dirB, "standing-orders.json"), '{"orders":[]}');
    await encB.writeEncrypted("traces.enc", "reply records");
    await encB.writeEncrypted("zz-last.enc", "the one that cannot be moved");
    const before = await filesOf(dirB);

    failing.name = "zz-last.enc";
    await expect(
      importProfileBackup(archive, dirB, { passphrase: PASSPHRASE, targetEncryptedStore: encB }),
    ).rejects.toThrow(/Simulated failure moving "zz-last\.enc"/);
    expect(failing.hits).toBe(1);

    // Byte for byte the profile that was here, with nothing of the backup left in it. (New
    // is this computer's key for the copies the restore sealed first: they are still kept.)
    const after = await filesOf(dirB);
    expect([...after.keys()].sort()).toEqual([...before.keys(), SNAPSHOT_KEY_FILE].sort());
    for (const [name, bytes] of before) {
      expect(after.get(name)?.equals(bytes), name).toBe(true);
    }
    expect((await encB.readEncrypted("memory.enc")).toString("utf8")).toContain(
      "A note of the profile that is here.",
    );

    // With nothing in the way the same restore goes through.
    failing.name = null;
    const result = await importProfileBackup(archive, dirB, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: encB,
    });
    expect(result.removedFiles).toEqual([
      "conversation.enc",
      "standing-orders.json",
      "traces.enc",
      "zz-last.enc",
    ]);
    expect((await encB.readEncrypted("memory.enc")).toString("utf8")).toContain(
      "A note from the backup.",
    );
  }, 120_000);

  it("puts back the old profile's plain notes file too, when a file before it could not be moved", async () => {
    const { archive, dirB, encB } = await twoProfiles();
    // Notes from before they were sealed, still lying beside the sealed ones; and a sealed
    // file of no backup, the first to be taken out, which cannot be moved.
    await writeFile(join(dirB, "memory.json"), '[{"text":"A note from long ago."}]');
    await encB.writeEncrypted("aa-first.enc", "the one that cannot be moved");
    const before = await filesOf(dirB);

    failing.name = "aa-first.enc";
    await expect(
      importProfileBackup(archive, dirB, { passphrase: PASSPHRASE, targetEncryptedStore: encB }),
    ).rejects.toThrow(/Simulated failure moving "aa-first\.enc"/);
    expect(failing.hits).toBe(1);

    const after = await filesOf(dirB);
    expect([...after.keys()].sort()).toEqual([...before.keys(), SNAPSHOT_KEY_FILE].sort());
    for (const [name, bytes] of before) {
      expect(after.get(name)?.equals(bytes), name).toBe(true);
    }

    // With nothing in the way it goes, with the other files the backup does not hold.
    failing.name = null;
    const result = await importProfileBackup(archive, dirB, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: encB,
    });
    expect(result.removedFiles).toEqual(["aa-first.enc", "memory.json"]);
    expect((await filesOf(dirB)).has("memory.json")).toBe(false);
  }, 120_000);

  it("says which files it could not put back, and where they are kept, instead of passing for undone", async () => {
    const { archive, dirB, encB } = await twoProfiles();
    await encB.writeEncrypted("traces.enc", "reply records");
    await encB.writeEncrypted("zz-last.enc", "the one that cannot be moved");
    const before = await filesOf(dirB);

    // The restore fails at the last file, and undoing it fails for one moved before that.
    failing.name = "zz-last.enc";
    failing.back = "traces.enc";
    const failure = await importProfileBackup(archive, dirB, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: encB,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    if (!(failure instanceof ProfileRestoreRollbackError)) {
      throw new Error(`Expected a ProfileRestoreRollbackError, got: ${String(failure)}`);
    }
    expect(failure.notPutBack).toEqual(["traces.enc"]);
    expect(failure.message).toMatch(/Simulated failure moving "zz-last\.enc"/);
    expect(failure.message).toMatch(/then failed for: traces\.enc\./);

    // The file is not lost: it is where the error says, as it was. All the rest is back.
    expect(failure.copiesIn).toHaveLength(1);
    const keptIn = failure.copiesIn[0] ?? "";
    expect(failure.message).toContain(keptIn);
    expect(
      (await readFile(join(keptIn, "traces.enc"))).equals(
        before.get("traces.enc") ?? Buffer.alloc(0),
      ),
    ).toBe(true);
    const after = await filesOf(dirB);
    expect([...after.keys()].sort()).toEqual(
      [...before.keys(), SNAPSHOT_KEY_FILE].filter((name) => name !== "traces.enc").sort(),
    );
    for (const [name, bytes] of after) {
      if (name !== SNAPSHOT_KEY_FILE) expect(before.get(name)?.equals(bytes), name).toBe(true);
    }
  }, 120_000);
});

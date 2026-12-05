import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore, KeyUnavailableError } from "../src/core/encryptedStore.ts";
import { quarantineLockedDataDir } from "../src/core/keyRecovery.ts";
import { openModelBundle, packModel } from "../src/core/modelBundle.ts";
import { sealedModelKeyMaterial } from "../src/core/modelKey.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  readPreRestoreBackupFile,
} from "../src/core/profileBackup.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import {
  boot,
  cleanUpRigs,
  contentsOf,
  makeRig,
  newDaemon,
  PROBE,
  type Rig,
  snapshotsOf,
  storeOf,
  writeThroughHerTool,
} from "./helpers/keysAndCopiesRig.ts";

/**
 * The undo copies (`snapshots/`), the copies a restore keeps (`pre-restore-backups/`) and
 * the imported character model are sealed with keys of their own (`snapshot-key.enc`,
 * `model-key.enc`), which are sealed with her data key. So whatever moves those keys must
 * move what they open with them, and a key that is missing is never quietly made anew over
 * copies it would not open: "Start fresh" sets all of it aside together, a missing key is
 * named, and a copy that does not open is never thrown away as if it were only old.
 */

const BACKUP_PASSPHRASE = "zp-keys-with-copies-backup-pass";
const OLD_TEXT = "The draft before she rewrote it.\n";

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanUpRigs();
});

interface Seeded {
  oldDataKey: Buffer;
  snapshotId: string;
  preRestoreDir: string;
  preRestoreName: string;
  preRestoreBytes: Buffer;
  modelSource: string;
}

/**
 * A daemon has run, made an undo copy through her write tool, and an imported model was
 * packed with her model key; then a backup was restored over the folder, which kept copies
 * of what it replaced. Stopped at the end.
 */
async function seed(rig: Rig): Promise<Seeded> {
  const daemon = await boot(rig);
  const target = join(rig.workspace, "draft.md");
  await writeFile(target, OLD_TEXT);
  const { snapshotId } = await writeThroughHerTool(daemon, target, "Her rewrite.\n");
  if (!snapshotId) throw new Error("The write was not recorded with a snapshot.");

  const enc = daemon.getEncryptedStore();
  if (!enc) throw new Error("The daemon has no store.");
  const modelSource = join(rig.root, "source", "Chara.pmx");
  await mkdir(join(rig.root, "source"), { recursive: true });
  await writeFile(modelSource, "Not a model: only a file with a model's extension.");
  const material = await sealedModelKeyMaterial(enc, join(rig.dataDir, "model.key"), true);
  if (!material) throw new Error("No model key was made.");
  await packModel(modelSource, join(rig.dataDir, "model.astranavi"), material);
  await daemon.stop();

  const archive = join(rig.root, "profile.anprof");
  await exportProfileBackup(rig.dataDir, archive, {
    passphrase: BACKUP_PASSPHRASE,
    encryptedStore: storeOf(rig),
  });
  const preRestoreBytes = await readFile(join(rig.dataDir, "config.enc"));
  const restored = await importProfileBackup(archive, rig.dataDir, {
    passphrase: BACKUP_PASSPHRASE,
    targetEncryptedStore: storeOf(rig),
  });
  if (!restored.backupSnapshotDir) throw new Error("The restore kept no copy.");

  const keys = [...rig.keyring.map.values()];
  expect(keys).toHaveLength(1);
  return {
    oldDataKey: Buffer.from(keys[0] ?? Buffer.alloc(0)),
    snapshotId,
    preRestoreDir: restored.backupSnapshotDir,
    preRestoreName: "config.enc",
    preRestoreBytes,
    modelSource,
  };
}

const KEPT_TOGETHER = ["snapshots", "pre-restore-backups", "model.astranavi"] as const;
const THEIR_KEYS = ["snapshot-key.enc", "model-key.enc"] as const;

describe("what a key opens stays with that key", () => {
  it('"Start fresh" sets the undo copies, the restore copies and the model aside with their keys', async () => {
    const rig = await makeRig("astra-zp-keys-fresh-");
    const seeded = await seed(rig);
    const foldersBefore = new Map(
      ["snapshots", "pre-restore-backups"].map(
        (name) => [name, contentsOf(join(rig.dataDir, name))] as const,
      ),
    );
    const modelBefore = await readFile(join(rig.dataDir, "model.astranavi"));

    // Her key is lost; she does not start, and the user chooses to start fresh.
    rig.keyring.map.clear();
    await expect(newDaemon(rig).start()).rejects.toBeInstanceOf(KeyUnavailableError);
    const moved = await quarantineLockedDataDir(rig.dataDir, { confirmQuarantine: true });
    const qDir = moved.quarantineDir;
    if (!qDir) throw new Error("Nothing was set aside.");

    // Named as set aside, gone from the data folder, and beside their keys in one folder.
    for (const name of [...KEPT_TOGETHER, ...THEIR_KEYS]) {
      expect(moved.movedFiles, name).toContain(name);
      expect(existsSync(join(rig.dataDir, name)), name).toBe(false);
      expect(existsSync(join(qDir, name)), name).toBe(true);
    }
    for (const [name, files] of foldersBefore) {
      expect(files.length, name).toBeGreaterThan(0);
      expect(contentsOf(join(qDir, name)), name).toEqual(files);
    }
    expect(readFileSync(join(qDir, "model.astranavi")).equals(modelBefore)).toBe(true);

    // She starts fresh, and an undo copy made now is made with a key of the new data key.
    const fresh = await boot(rig);
    const other = join(rig.workspace, "other.md");
    await writeFile(other, "another file\n");
    const made = await writeThroughHerTool(fresh, other, "changed\n");
    expect(made.said).not.toContain("Undo is unavailable");
    expect(made.snapshotId).not.toBeNull();
    await fresh.stop();

    // And if the old key turns up again, everything that was set aside opens with it.
    const old = new EncryptedStore({ dataDir: qDir, key: seeded.oldDataKey });
    const oldSnapshots = new SnapshotUndoManager({
      snapshotRoot: join(qDir, "snapshots"),
      encryptedStore: old,
      home: rig.root,
      enableNativeSnapshots: false,
    });
    expect((await oldSnapshots.getSnapshot(seeded.snapshotId))?.snapshotId).toBe(seeded.snapshotId);
    const copy = await readPreRestoreBackupFile(
      old,
      join(qDir, "pre-restore-backups", readdirSync(join(qDir, "pre-restore-backups"))[0] ?? ""),
      seeded.preRestoreName,
    );
    expect(copy.equals(seeded.preRestoreBytes)).toBe(true);
    const material = await sealedModelKeyMaterial(old, join(qDir, "model.key"), false);
    if (!material) throw new Error("The model key did not come along.");
    expect((await openModelBundle(join(qDir, "model.astranavi"), material))?.fileCount).toBe(1);
  }, 120_000);

  it("a restore into a locked folder that fails puts the copies and the model back with their keys", async () => {
    const rig = await makeRig("astra-zp-keys-rollback-");
    await seed(rig);
    const archive = join(rig.root, "profile.anprof");
    const before = contentsOf(rig.dataDir);

    rig.keyring.map.clear();
    const seal = EncryptedStore.prototype.seal;
    vi.spyOn(EncryptedStore.prototype, "seal").mockImplementation(function (
      this: EncryptedStore,
      plaintext,
      context,
      salt,
    ) {
      if (context?.startsWith("pre-restore:")) throw new Error("sealing a copy failed");
      return seal.call(this, plaintext, context, salt);
    });
    await expect(
      importProfileBackup(archive, rig.dataDir, {
        passphrase: BACKUP_PASSPHRASE,
        lockedRecoveryKeyring: { keyring: rig.keyring, secretBackend: PROBE },
      }),
    ).rejects.toThrow("sealing a copy failed");
    vi.restoreAllMocks();

    expect(existsSync(join(rig.dataDir, "quarantined-locked"))).toBe(false);
    expect(contentsOf(rig.dataDir)).toEqual(before);
  }, 120_000);

  it("a restore into a locked folder sets the old copies and the model aside with their keys", async () => {
    const rig = await makeRig("astra-zp-keys-locked-restore-");
    const seeded = await seed(rig);
    const archive = join(rig.root, "profile.anprof");
    const oldSnapshots = contentsOf(join(rig.dataDir, "snapshots"));

    rig.keyring.map.clear();
    const result = await importProfileBackup(archive, rig.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      lockedRecoveryKeyring: { keyring: rig.keyring, secretBackend: PROBE },
    });
    const qRoot = join(rig.dataDir, "quarantined-locked");
    const qFolders = readdirSync(qRoot);
    expect(qFolders).toHaveLength(1);
    const qDir = join(qRoot, qFolders[0] ?? "");
    for (const name of [...KEPT_TOGETHER, ...THEIR_KEYS]) {
      expect(existsSync(join(qDir, name)), name).toBe(true);
    }
    expect(contentsOf(join(qDir, "snapshots"))).toEqual(oldSnapshots);
    expect(existsSync(join(rig.dataDir, "snapshots"))).toBe(false);
    expect(existsSync(join(rig.dataDir, "model.astranavi"))).toBe(false);

    // The restored profile starts, and its own copies open with its own key.
    const again = await boot(rig);
    await again.stop();
    if (!result.backupSnapshotDir) throw new Error("The restore kept no copy.");
    await readPreRestoreBackupFile(storeOf(rig), result.backupSnapshotDir, "key-slots.json");
    // The old ones still open with the old key, where they were set aside.
    const old = new EncryptedStore({ dataDir: qDir, key: seeded.oldDataKey });
    const restoredBefore = readdirSync(join(qDir, "pre-restore-backups"));
    expect(restoredBefore).toHaveLength(1);
    const copy = await readPreRestoreBackupFile(
      old,
      join(qDir, "pre-restore-backups", restoredBefore[0] ?? ""),
      seeded.preRestoreName,
    );
    expect(copy.equals(seeded.preRestoreBytes)).toBe(true);
  }, 120_000);

  it("a missing snapshot key is not made anew over sealed copies: nothing is written or pruned", async () => {
    const rig = await makeRig("astra-zp-keys-missing-");
    await seed(rig);
    await rm(join(rig.dataDir, "snapshot-key.enc"));
    const snapshotsBefore = contentsOf(join(rig.dataDir, "snapshots"));
    const preRestoreBefore = contentsOf(join(rig.dataDir, "pre-restore-backups"));

    const daemon = await boot(rig);
    const target = join(rig.workspace, "draft.md");
    const before = await readFile(target, "utf8").catch(() => null);
    const tried = await writeThroughHerTool(daemon, target, "Another rewrite.\n");
    // A change that could not be undone is not made: she says why, and the file is as it was.
    expect(tried.said).toMatch(/^That failed: this write was not made/);
    expect(tried.said).toMatch(/snapshot-key\.enc.*missing/i);
    expect(tried.snapshotId).toBeNull();
    expect(await readFile(target, "utf8").catch(() => null)).toBe(before);
    await expect(
      snapshotsOf(daemon).capturePreChange({
        tool: "write_file",
        paths: [target],
        reason: "write_file",
        workspace: rig.workspace,
      }),
    ).rejects.toThrow(/snapshot-key\.enc.*missing/i);
    // What her command tool asks before a command whose files cannot be named: the same answer.
    await expect(snapshotsOf(daemon).assertCanKeepCopies()).rejects.toThrow(
      /snapshot-key\.enc.*missing/i,
    );
    expect(existsSync(join(rig.dataDir, "snapshot-key.enc"))).toBe(false);
    expect(contentsOf(join(rig.dataDir, "snapshots"))).toEqual(snapshotsBefore);
    await daemon.stop();

    // A restore over the folder refuses before it replaces anything, for the same reason.
    const archive = join(rig.root, "profile.anprof");
    const everything = contentsOf(rig.dataDir);
    await expect(
      importProfileBackup(archive, rig.dataDir, {
        passphrase: BACKUP_PASSPHRASE,
        targetEncryptedStore: storeOf(rig),
      }),
    ).rejects.toThrow(/snapshot-key\.enc.*missing/i);
    expect(existsSync(join(rig.dataDir, "snapshot-key.enc"))).toBe(false);
    expect(contentsOf(join(rig.dataDir, "pre-restore-backups"))).toEqual(preRestoreBefore);
    expect(
      contentsOf(rig.dataDir).filter(([name]) => !name.startsWith("pre-restore-backups")),
    ).toEqual(everything.filter(([name]) => !name.startsWith("pre-restore-backups")));
  }, 120_000);

  it("an undo copy that does not open is kept, not pruned as the oldest", async () => {
    const rig = await makeRig("astra-zp-keys-prune-");
    const daemon = await boot(rig);
    const root = join(rig.dataDir, "snapshots");
    const folders = (): string[] => (existsSync(root) ? readdirSync(root).sort() : []);

    const first = join(rig.workspace, "first.md");
    await writeFile(first, "first\n");
    expect(
      (await writeThroughHerTool(daemon, first, "first, changed\n")).snapshotId,
    ).not.toBeNull();
    const [damaged] = folders();
    if (!damaged) throw new Error("No undo copy was made.");
    // Its record no longer opens (changed on disk, or sealed under a key that was lost).
    const manifest = join(root, damaged, "manifest.enc");
    const envelope = JSON.parse(await readFile(manifest, "utf8")) as { ciphertext: string };
    const flipped = Buffer.from(envelope.ciphertext, "base64");
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    await writeFile(
      manifest,
      JSON.stringify({ ...envelope, ciphertext: flipped.toString("base64") }),
    );
    const damagedBytes = contentsOf(join(root, damaged));

    // Room for two: making more prunes the oldest that can be opened, never this one.
    const manager = snapshotsOf(daemon);
    (manager as unknown as { maxSnapshotCount: number }).maxSnapshotCount = 2;
    for (const name of ["second.md", "third.md", "fourth.md"]) {
      const file = join(rig.workspace, name);
      await writeFile(file, `${name}\n`);
      expect((await writeThroughHerTool(daemon, file, "changed\n")).snapshotId).not.toBeNull();
    }
    expect(folders()).toContain(damaged);
    expect(contentsOf(join(root, damaged))).toEqual(damagedBytes);
  }, 120_000);
});

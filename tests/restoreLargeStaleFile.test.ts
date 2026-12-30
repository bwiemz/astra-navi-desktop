import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  MAX_RESEALED_BY_RESTORE_BYTES,
  PRE_RESTORE_UNDER_DATA_KEY_SUFFIX,
  readPreRestoreBackupFile,
} from "../src/core/profileBackup.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * A restore takes out the files of the old profile that the backup does not hold, keeping each
 * as a sealed copy. One too large to be re-sealed then is moved aside as it is, under a name
 * that says it is sealed with her data key (`<name>.under-data-key`), and the next start makes
 * it a copy. That name must never be given to a readable file: one that is not one of her
 * envelopes stops the restore before anything is replaced. (One there when the restore starts
 * is refused by the restore's opening check of her key; a locked folder's go to Start fresh's
 * quarantine first. What is left is one written while the restore runs.)
 */

const PASSPHRASE = "large-stale-file-pass";
const BACKUP_PASSPHRASE = "large-stale-file-backup";
const CANARY = "LargeStaleReadableCanary";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function profileWithBackup(): Promise<{ root: string; dataDir: string; archive: string }> {
  const root = await mkdtemp(join(tmpdir(), "astra-large-stale-"));
  tempDirs.push(root);
  const dataDir = join(root, "data");
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(root, "workspace"),
    cacheDirOverride: join(root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: PASSPHRASE,
  });
  await daemon.start();
  await daemon.stop();
  const archive = join(root, "profile.anprof");
  await exportProfileBackup(dataDir, archive, {
    passphrase: BACKUP_PASSPHRASE,
    encryptedStore: new EncryptedStore({ dataDir, passphrase: PASSPHRASE }),
  });
  return { root, dataDir, archive };
}

function openStore(dataDir: string): EncryptedStore {
  const enc = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
  enc.verifyKeyAccess();
  return enc;
}

/** Every file under `dir`, with the digest of what it holds. */
function contents(dir: string): Map<string, string> {
  const seen = new Map<string, string>();
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    seen.set(full, createHash("sha256").update(readFileSync(full)).digest("hex"));
  }
  return seen;
}

/** Readable, and larger than a restore re-seals: it must never be kept under a sealed name. */
function writeReadableLargeFile(path: string): void {
  const line = `{"note":"${CANARY}"}\n`;
  writeFileSync(path, line.repeat(Math.ceil((MAX_RESEALED_BY_RESTORE_BYTES + 1024) / line.length)));
}

describe("a stale file too large to be re-sealed during a restore", () => {
  it("that is there when the restore starts and is not one of her envelopes: nothing is replaced", async () => {
    const { dataDir, archive } = await profileWithBackup();
    // Put there by another program, or by hand, after she started.
    const store = openStore(dataDir);
    writeReadableLargeFile(join(dataDir, "notes-dump.enc"));
    const before = contents(dataDir);

    const refused = await importProfileBackup(archive, dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: store,
    }).then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    // Named, by its name alone.
    expect(refused).toMatch(/^"notes-dump\.enc" in her data folder does not open as one of her/);
    expect(refused).toMatch(/Nothing was changed\.$/);
    expect(refused).not.toContain(dataDir);
    expect(contents(dataDir)).toEqual(before);
    expect(existsSync(join(dataDir, "pre-restore-backups"))).toBe(false);
  }, 180_000);

  it("that arrives after the restore has checked her files and is not one of her envelopes: nothing is replaced", async () => {
    const { dataDir, archive } = await profileWithBackup();
    const store = openStore(dataDir);
    // The restore opens every sealed file there with her key when it starts; this one is
    // written by another program just after that check.
    const check = store.verifyKeyAccess.bind(store);
    let before: Map<string, string> | null = null;
    store.verifyKeyAccess = () => {
      const status = check();
      if (!before) {
        writeReadableLargeFile(join(dataDir, "notes-dump.enc"));
        before = contents(dataDir);
      }
      return status;
    };

    await expect(
      importProfileBackup(archive, dataDir, {
        passphrase: BACKUP_PASSPHRASE,
        targetEncryptedStore: store,
      }),
    ).rejects.toThrow(/notes-dump\.enc.*Nothing was replaced/);
    expect(before).not.toBeNull();
    expect(contents(dataDir)).toEqual(before);
    expect(existsSync(join(dataDir, "pre-restore-backups"))).toBe(false);
  }, 180_000);

  it("that is one of her envelopes is still set aside, and made a sealed copy at the next start", async () => {
    const { root, dataDir, archive } = await profileWithBackup();
    const enc = openStore(dataDir);
    // Large enough that its envelope passes the size a restore re-seals.
    const big = Buffer.alloc(49 * 1024 * 1024, 7);
    await enc.writeEncrypted("big-log.enc", big);

    const result = await importProfileBackup(archive, dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: openStore(dataDir),
    });
    expect(result.removedFiles).toContain("big-log.enc");
    const kept = result.backupSnapshotDir;
    if (!kept) throw new Error("the restore kept no copy");
    expect(existsSync(join(kept, `big-log.enc${PRE_RESTORE_UNDER_DATA_KEY_SUFFIX}`))).toBe(true);

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "workspace"),
      cacheDirOverride: join(root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: PASSPHRASE,
    });
    await daemon.start();
    await daemon.stop();
    expect(existsSync(join(kept, `big-log.enc${PRE_RESTORE_UNDER_DATA_KEY_SUFFIX}`))).toBe(false);
    expect(
      (await readPreRestoreBackupFile(openStore(dataDir), kept, "big-log.enc")).equals(big),
    ).toBe(true);
  }, 180_000);
});

import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  readPreRestoreBackupFile,
} from "../src/core/profileBackup.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  boot,
  cleanUpRigs,
  makeRig,
  notAnEnvelope,
  type Rig,
  storeOf,
} from "./helpers/keysAndCopiesRig.ts";

/**
 * A restore makes the profile the backup's: a sealed file of the old profile that the backup
 * does not hold (a closed segment of her reply records, say) is taken out of the data folder
 * and kept in the restore's folder under `pre-restore-backups/`. There it must be what every
 * other copy there is: sealed under the key of the local copies, so it opens after a change
 * of her data key (which never looks in that folder), and readable with
 * `readPreRestoreBackupFile` straight away. A file too large to be re-sealed during the
 * restore is kept as it is, named so, and re-sealed at the next start.
 */

const BACKUP_PASSPHRASE = "zp-stale-copies-backup-pass";
const OLD_PASSPHRASE = "zp-stale-copies-old-store-pass";
const NEW_PASSPHRASE = "zp-stale-copies-new-store-pass";
const STALE = "traces-0000000001.enc";
const STALE_TEXT = '{"said":"CanaryStaleSegmentMarmot"}\n';

afterEach(cleanUpRigs);

function passphraseDaemon(rig: Rig, passphrase: string): AstraDaemon {
  return new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });
}

describe("what a restore takes out of the profile", () => {
  it("is kept sealed under the copies' key, and opens after the passphrase is changed", async () => {
    const rig = await makeRig("astra-zp-stale-pass-");
    const first = passphraseDaemon(rig, OLD_PASSPHRASE);
    await first.start();
    await first.stop();
    const store = new EncryptedStore({ dataDir: rig.dataDir, passphrase: OLD_PASSPHRASE });
    const archive = join(rig.root, "profile.anprof");
    await exportProfileBackup(rig.dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: store,
    });
    // Written after the backup was made, so the backup does not hold it.
    await store.writeEncrypted(STALE, STALE_TEXT);

    const result = await importProfileBackup(archive, rig.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: store,
    });
    expect(result.removedFiles).toContain(STALE);
    const backupDir = result.backupSnapshotDir;
    if (!backupDir) throw new Error("The restore kept no copy.");
    expect(existsSync(join(rig.dataDir, STALE))).toBe(false);
    // Sealed as a copy at once, and nothing else of it is left in the restore's folder.
    expect(readdirSync(backupDir).filter((name) => name.startsWith(STALE))).toEqual([
      `${STALE}.copy.enc`,
    ]);
    expect((await readPreRestoreBackupFile(store, backupDir, STALE)).toString("utf8")).toBe(
      STALE_TEXT,
    );

    // Her passphrase is changed (her data key with it); the copy still opens.
    await store.rotateKey(NEW_PASSPHRASE);
    const changed = new EncryptedStore({ dataDir: rig.dataDir, passphrase: NEW_PASSPHRASE });
    expect((await readPreRestoreBackupFile(changed, backupDir, STALE)).toString("utf8")).toBe(
      STALE_TEXT,
    );
  }, 120_000);

  it("too large to re-seal during the restore: opens now, is re-sealed at the next start, and survives a key change", async () => {
    const rig = await makeRig("astra-zp-stale-large-");
    await (await boot(rig)).stop();
    const archive = join(rig.root, "profile.anprof");
    await exportProfileBackup(rig.dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: storeOf(rig),
    });
    // Its sealed form is larger than the 64 MiB a restore reads of any one file.
    const large = randomBytes(50 * 1024 * 1024);
    await storeOf(rig).writeEncrypted(STALE, large);

    const result = await importProfileBackup(archive, rig.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: storeOf(rig),
    });
    const backupDir = result.backupSnapshotDir;
    if (!backupDir) throw new Error("The restore kept no copy.");
    expect(result.removedFiles).toContain(STALE);
    expect(existsSync(join(rig.dataDir, STALE))).toBe(false);
    const kept = readdirSync(backupDir).filter((name) => name.startsWith(STALE));
    expect(kept).toHaveLength(1);
    expect(kept[0]).not.toBe(`${STALE}.copy.enc`);
    // Still a sealed envelope (under her data key) and already readable as a copy.
    expect(notAnEnvelope(readFileSync(join(backupDir, kept[0] ?? "")))).toBeNull();
    expect((await readPreRestoreBackupFile(storeOf(rig), backupDir, STALE)).equals(large)).toBe(
      true,
    );

    // The next start re-seals it as a copy, while her key still opens it.
    await (await boot(rig)).stop();
    expect(readdirSync(backupDir).filter((name) => name.startsWith(STALE))).toEqual([
      `${STALE}.copy.enc`,
    ]);
    await storeOf(rig).rotateKey(randomBytes(32));
    expect((await readPreRestoreBackupFile(storeOf(rig), backupDir, STALE)).equals(large)).toBe(
      true,
    );
  }, 240_000);
});

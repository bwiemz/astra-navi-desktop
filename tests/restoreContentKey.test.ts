import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { rewriteArchive } from "./helpers/anprofArchive.ts";

/**
 * A backup made before her.db's lookups were keyed holds no `content-key.enc`, and its
 * lookups (which connector an item came from, among others) are plain. A restore re-seals it
 * in a staging folder, which keys those lookups with a content key made there. That key has to
 * come with the restored files: otherwise the next start makes another one, and every lookup
 * keyed during the restore never matches again (purging a connector would leave its items).
 */

const SOURCE_PASSPHRASE = "content-key-source-pass";
const BACKUP_PASSPHRASE = "content-key-backup-pass";
const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.stop();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function memoryKeyring(): KeyringSecretBackend & { map: Map<string, Buffer> } {
  const map = new Map<string, Buffer>();
  return {
    map,
    getSecret: (id) => {
      const value = map.get(id);
      return value ? Buffer.from(value) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

type Unlock =
  { encryptionPassphrase: string } | { keyring: KeyringSecretBackend; secretBackend: typeof PROBE };

async function boot(root: string, dataDir: string, unlock: Unlock): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(root, "workspace"),
    cacheDirOverride: join(root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...unlock,
  });
  daemons.push(daemon);
  await daemon.start();
  return daemon;
}

async function stop(daemon: AstraDaemon): Promise<void> {
  daemons.splice(daemons.indexOf(daemon), 1);
  await daemon.stop();
}

/** A data folder of hers holding one email connector item, as this version leaves it. */
async function folderWithMail(root: string): Promise<string> {
  const source = join(root, "source");
  const mail = join(root, "mail", "plan.eml");
  await mkdir(join(root, "mail"), { recursive: true });
  await writeFile(
    mail,
    "From: someone@local.test\r\nSubject: Plan\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n\r\nThe plan.",
  );
  const daemon = await boot(root, source, { encryptionPassphrase: SOURCE_PASSPHRASE });
  const rpc = (name: string, params: Record<string, unknown>): Promise<unknown> => {
    const handler = daemon.getRegisteredRpcHandler(name);
    if (!handler) throw new Error(`${name} is not registered`);
    return Promise.resolve(handler(params, { emitEvent: () => undefined }));
  };
  await rpc("connectors.enable", { kind: "email", scopePromptConfirmed: true, sources: [mail] });
  await rpc("connectors.ingest", { kind: "email" });
  await stop(daemon);
  return source;
}

/** Makes the her.db at `path` as a version from before the content key left it. */
function asOlderHerDb(path: string): void {
  const db = new DatabaseSync(path);
  try {
    const changed = db.prepare("UPDATE connector_items SET source_kind = 'email'").run();
    expect(changed.changes).toBe(1);
    // That version had not sealed every column this one seals (its note says so, an older
    // one): its her.db is brought over once, not refused as changed by someone.
    db.prepare("DELETE FROM brought_over WHERE what LIKE 'sealed-rows:%'").run();
    db.prepare("INSERT INTO brought_over (what) VALUES ('sealed-rows:v4')").run();
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } finally {
    db.close();
  }
}

/**
 * A backup as a version from before the content key made it: her.db with one email connector
 * item whose kind is kept plain, and no `content-key.enc`.
 */
async function olderBackup(root: string): Promise<string> {
  const source = await folderWithMail(root);
  const archive = join(root, "older.anprof");
  await exportProfileBackup(source, archive, {
    passphrase: BACKUP_PASSPHRASE,
    encryptedStore: new EncryptedStore({ dataDir: source, passphrase: SOURCE_PASSPHRASE }),
  });
  await rewriteArchive(archive, BACKUP_PASSPHRASE, async (files) => {
    expect(files.has("content-key.enc")).toBe(true);
    files.delete("content-key.enc");
    files.delete("content-key-upgrade.enc");
    const herDb = files.get("her.db");
    if (!herDb) throw new Error("the backup holds no her.db");
    const scratch = await mkdtemp(join(tmpdir(), "astra-older-herdb-"));
    tempDirs.push(scratch);
    const path = join(scratch, "her.db");
    await writeFile(path, herDb);
    asOlderHerDb(path);
    files.set("her.db", await readFile(path));
    return files;
  });
  return archive;
}

describe("restoring a backup made before her.db's lookups were keyed", () => {
  it("keeps the lookups the restore keys matching after the next start (her data open, passphrase)", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-restore-content-key-"));
    tempDirs.push(root);
    const archive = await olderBackup(root);
    const target = join(root, "target");
    const unlock = { encryptionPassphrase: "content-key-target-pass" };
    await stop(await boot(root, target, unlock));

    const enc = new EncryptedStore({ dataDir: target, passphrase: unlock.encryptionPassphrase });
    enc.verifyKeyAccess();
    await importProfileBackup(archive, target, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: enc,
    });

    const after = await boot(root, target, unlock);
    const purged = await after.purgeConnectorData({ kind: "email" });
    expect(purged.itemIds).toHaveLength(1);
  }, 180_000);

  it("keeps them matching after a restore into a locked folder (keyring)", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-restore-content-key-locked-"));
    tempDirs.push(root);
    const archive = await olderBackup(root);
    const target = join(root, "target");
    const keyring = memoryKeyring();
    const unlock = { keyring, secretBackend: PROBE };
    await stop(await boot(root, target, unlock));

    // Her key is gone: the settings window restores through the recovery path.
    keyring.map.clear();
    await importProfileBackup(archive, target, {
      passphrase: BACKUP_PASSPHRASE,
      lockedRecoveryKeyring: unlock,
    });

    const after = await boot(root, target, unlock);
    const purged = await after.purgeConnectorData({ kind: "email" });
    expect(purged.itemIds).toHaveLength(1);
  }, 180_000);
});

describe("a backup exported from a folder from before her.db's lookups were keyed", () => {
  it("carries the key the export keyed them with: they match once it is restored", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-export-content-key-"));
    tempDirs.push(root);
    // The folder as a version from before the content key left it, exported by this one
    // before any start of it opened her.db there.
    const source = await folderWithMail(root);
    await rm(join(source, "content-key.enc"));
    await rm(join(source, "content-key-upgrade.enc"), { force: true });
    asOlderHerDb(join(source, "her.db"));
    const archive = join(root, "exported.anprof");
    const sourceStore = new EncryptedStore({ dataDir: source, passphrase: SOURCE_PASSPHRASE });
    await exportProfileBackup(source, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: sourceStore,
    });

    const target = join(root, "target");
    const unlock = { encryptionPassphrase: "export-content-key-target-pass" };
    await stop(await boot(root, target, unlock));
    const enc = new EncryptedStore({ dataDir: target, passphrase: unlock.encryptionPassphrase });
    enc.verifyKeyAccess();
    await importProfileBackup(archive, target, {
      passphrase: BACKUP_PASSPHRASE,
      targetEncryptedStore: enc,
    });

    const after = await boot(root, target, unlock);
    const purged = await after.purgeConnectorData({ kind: "email" });
    expect(purged.itemIds).toHaveLength(1);
  }, 180_000);
});

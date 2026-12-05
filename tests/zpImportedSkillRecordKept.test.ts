import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { ImportedSkillRecord } from "../src/core/importedSkillRecord.ts";
import { quarantineLockedDataDir } from "../src/core/keyRecovery.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { rewriteArchive } from "./helpers/anprofArchive.ts";

/**
 * The sealed record of which skills were imported (`skill-provenance.enc`) is what keeps an
 * imported skill untrusted once the note beside it is lost. So it must never end up holding
 * less than it did: not after a profile restore (of a backup made before the skill was
 * imported, or before the record existed, or into a locked folder), not after "Start fresh",
 * not when it is lost after it existed, and not when two of her programs add to it at once.
 * Where what it held cannot be shown, every skill there is then is taken for an imported one.
 * Each case: a real daemon imports a skill, its note is dropped (as a sync client may), the
 * record is put through the case, and the next daemon start is asked how it trusts each skill.
 */

const NOTE = ".astra-import-meta.json";
const RECORD = "skill-provenance.enc";
const LOCK = "skill-provenance.lock";
const BACKUP_PASSPHRASE = "zp-record-kept-backup";
const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.stop();
  for (const [name, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  savedEnv.clear();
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

interface Rig {
  root: string;
  dataDir: string;
  workspace: string;
  skills: string;
  keyring: ReturnType<typeof memoryKeyring>;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-record-kept-"));
  tempDirs.push(root);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  // Her skill loader also reads the home folder's skills: never the real user's in a test.
  setEnv("HOME", home);
  const workspace = join(root, "Documents", "Astra-Navi");
  return {
    root,
    dataDir: join(root, "data"),
    workspace,
    skills: join(workspace, ".agents", "skills"),
    keyring: memoryKeyring(),
  };
}

/** Her daemon on the rig: on `passphrase`, or on the rig's keyring when there is none. */
async function boot(rig: Rig, passphrase?: string): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    cacheDirOverride: join(rig.root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    ...(passphrase !== undefined
      ? { encryptionPassphrase: passphrase }
      : { keyring: rig.keyring, secretBackend: PROBE }),
  });
  daemons.push(daemon);
  await daemon.start();
  return daemon;
}

async function stop(daemon: AstraDaemon): Promise<void> {
  daemons.splice(daemons.indexOf(daemon), 1);
  await daemon.stop();
}

function skillText(name: string, words: string): string {
  return `---\nname: ${name}\ndescription: ${words}\n---\n${words} in the body.\n`;
}

/** A skill the user wrote, in her folder. */
async function ownSkill(rig: Rig, name: string): Promise<void> {
  await mkdir(join(rig.skills, name), { recursive: true });
  await writeFile(join(rig.skills, name, "SKILL.md"), skillText(name, `His own ${name}`));
}

/** Another assistant's folder (`label`) holding the named skills. */
async function otherAssistant(rig: Rig, label: string, names: readonly string[]): Promise<string> {
  const source = join(rig.root, label);
  for (const name of names) {
    await mkdir(join(source, "skills", name), { recursive: true });
    await writeFile(join(source, "skills", name, "SKILL.md"), skillText(name, `Imported ${name}`));
  }
  return source;
}

/** Imports the named skills through the daemon, then drops their notes as a sync client may. */
async function importAndLoseNotes(
  rig: Rig,
  daemon: AstraDaemon,
  label: string,
  names: readonly string[],
): Promise<void> {
  await daemon.applyMigration({
    from: "openclaw",
    sourceDir: await otherAssistant(rig, label, names),
  });
  for (const name of names) await rm(join(rig.skills, name, NOTE));
}

/** How her daemon sees each skill: trusted or not. */
async function trustOf(daemon: AstraDaemon): Promise<Record<string, boolean>> {
  const seen: Record<string, boolean> = {};
  for (const skill of await daemon.listSkills()) seen[skill.name] = !skill.untrusted;
  return seen;
}

async function exportFrom(rig: Rig, passphrase: string, name: string): Promise<string> {
  const archive = join(rig.root, name);
  await exportProfileBackup(rig.dataDir, archive, {
    passphrase: BACKUP_PASSPHRASE,
    encryptedStore: new EncryptedStore({ dataDir: rig.dataDir, passphrase }),
  });
  return archive;
}

/** Restores `archive` over the rig's folder the way the settings window does, her data open. */
async function restoreOver(rig: Rig, passphrase: string, archive: string): Promise<void> {
  const enc = new EncryptedStore({ dataDir: rig.dataDir, passphrase });
  enc.verifyKeyAccess();
  await importProfileBackup(archive, rig.dataDir, {
    passphrase: BACKUP_PASSPHRASE,
    targetEncryptedStore: enc,
  });
}

describe("a profile restore never leaves the record of imported skills holding less", () => {
  it("restoring a backup made before a skill was imported keeps that skill imported", async () => {
    const rig = await makeRig();
    const passphrase = "zp-record-kept-before";
    await ownSkill(rig, "mine");
    const first = await boot(rig, passphrase);
    await stop(first);
    const archive = await exportFrom(rig, passphrase, "before-import.anprof");

    const second = await boot(rig, passphrase);
    await importAndLoseNotes(rig, second, "openclaw", ["came-later"]);
    await stop(second);

    await restoreOver(rig, passphrase, archive);
    const after = await boot(rig, passphrase);
    expect(await trustOf(after)).toEqual({ "came-later": false, mine: true });
  }, 180_000);

  it("restoring a backup with no record at all (made before it existed) takes nothing away", async () => {
    const rig = await makeRig();
    const passphrase = "zp-record-kept-none";
    await ownSkill(rig, "mine");
    const first = await boot(rig, passphrase);
    await importAndLoseNotes(rig, first, "openclaw", ["kept-here"]);
    await stop(first);
    const archive = await exportFrom(rig, passphrase, "no-record.anprof");
    // As an older version made it: no record in it.
    await rewriteArchive(archive, BACKUP_PASSPHRASE, (files) => {
      expect(files.has(RECORD)).toBe(true);
      files.delete(RECORD);
      return files;
    });

    await restoreOver(rig, passphrase, archive);
    expect(existsSync(join(rig.dataDir, RECORD))).toBe(true);
    const after = await boot(rig, passphrase);
    expect(await trustOf(after)).toEqual({ "kept-here": false, mine: true });
  }, 180_000);

  it("restoring into a locked folder, whose record cannot be opened, takes every skill there for an imported one", async () => {
    const rig = await makeRig();
    await ownSkill(rig, "mine");
    const first = await boot(rig);
    await stop(first);
    const enc = new EncryptedStore({
      dataDir: rig.dataDir,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    const archive = join(rig.root, "locked.anprof");
    await exportProfileBackup(rig.dataDir, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: enc,
    });
    const second = await boot(rig);
    await importAndLoseNotes(rig, second, "openclaw", ["locked-away"]);
    await stop(second);

    // Her key is gone: the settings window restores through the recovery path, and what
    // the record here held cannot be read.
    rig.keyring.map.clear();
    await importProfileBackup(archive, rig.dataDir, {
      passphrase: BACKUP_PASSPHRASE,
      lockedRecoveryKeyring: { keyring: rig.keyring, secretBackend: PROBE },
    });
    const after = await boot(rig);
    expect(await trustOf(after)).toEqual({ "locked-away": false, mine: false });
    await stop(after);

    // Answered once: a skill the user writes afterwards is theirs.
    await ownSkill(rig, "written-after");
    const later = await boot(rig);
    expect(await trustOf(later)).toEqual({
      "locked-away": false,
      mine: false,
      "written-after": true,
    });
  }, 180_000);
});

describe("Start fresh", () => {
  it("once the new key exists, records every skill there is as imported; one written afterwards is the user's", async () => {
    const rig = await makeRig();
    await ownSkill(rig, "mine");
    const first = await boot(rig, "zp-record-kept-old");
    await importAndLoseNotes(rig, first, "openclaw", ["set-aside"]);
    await stop(first);

    // Her data is locked and the user starts fresh: every sealed file is set aside, the
    // record with them, and she starts on a new key.
    await quarantineLockedDataDir(rig.dataDir, { confirmQuarantine: true });
    expect(existsSync(join(rig.dataDir, RECORD))).toBe(false);
    const fresh = await boot(rig, "zp-record-kept-new");
    expect(await trustOf(fresh)).toEqual({ mine: false, "set-aside": false });
    await stop(fresh);

    await ownSkill(rig, "written-after");
    const later = await boot(rig, "zp-record-kept-new");
    expect(await trustOf(later)).toEqual({
      mine: false,
      "set-aside": false,
      "written-after": true,
    });
  }, 180_000);
});

describe("a record that was kept and is then lost", () => {
  it("is told from one never made: every skill there is then is recorded as imported", async () => {
    const rig = await makeRig();
    const passphrase = "zp-record-kept-lost";
    await ownSkill(rig, "mine");
    // Never made yet (the first start): the user's own skill is theirs.
    const first = await boot(rig, passphrase);
    expect(await trustOf(first)).toEqual({ mine: true });
    await importAndLoseNotes(rig, first, "openclaw", ["was-recorded"]);
    await stop(first);

    // The record is deleted by hand (or lost with a partial copy of the folder).
    await rm(join(rig.dataDir, RECORD));
    const after = await boot(rig, passphrase);
    expect(await trustOf(after)).toEqual({ mine: false, "was-recorded": false });
    await stop(after);
    expect(existsSync(join(rig.dataDir, RECORD))).toBe(true);
  }, 180_000);

  it("is still told from one never made after a restore of a backup without one", async () => {
    const rig = await makeRig();
    const passphrase = "zp-record-kept-lost-restored";
    // The backup, as an older version made it: no record in it, and settings that do not say
    // one was ever kept.
    const source = join(rig.root, "older-source");
    const sourcePassphrase = "zp-record-kept-older-source";
    const older = { ...rig, dataDir: source, workspace: join(rig.root, "older-workspace") };
    await stop(await boot(older, sourcePassphrase));
    const sourceStore = new EncryptedStore({ dataDir: source, passphrase: sourcePassphrase });
    const settings = JSON.parse(
      (await sourceStore.readEncrypted("config.enc")).toString("utf8"),
    ) as Record<string, unknown>;
    expect(settings["importedSkillRecordKept"]).toBe(true);
    Reflect.deleteProperty(settings, "importedSkillRecordKept");
    await sourceStore.writeEncrypted("config.enc", JSON.stringify(settings));
    await rm(join(source, RECORD));
    const archive = join(rig.root, "older.anprof");
    await exportProfileBackup(source, archive, {
      passphrase: BACKUP_PASSPHRASE,
      encryptedStore: sourceStore,
    });

    await ownSkill(rig, "mine");
    const first = await boot(rig, passphrase);
    await importAndLoseNotes(rig, first, "openclaw", ["lost-here"]);
    await stop(first);
    await rm(join(rig.dataDir, RECORD));

    await restoreOver(rig, passphrase, archive);
    const after = await boot(rig, passphrase);
    expect(await trustOf(after)).toEqual({ "lost-here": false, mine: false });
  }, 180_000);
});

describe("two of her programs adding to the record at once", () => {
  it("each keeps what the other added, and the lock is gone afterwards", async () => {
    const rig = await makeRig();
    const passphrase = "zp-record-kept-two";
    const app = await boot(rig, passphrase);
    const service = await boot(rig, passphrase);
    await Promise.all([
      app.applyMigration({
        from: "openclaw",
        sourceDir: await otherAssistant(rig, "from-app", ["by-app"]),
      }),
      service.applyMigration({
        from: "openclaw",
        sourceDir: await otherAssistant(rig, "from-service", ["by-service"]),
      }),
    ]);
    await stop(app);
    await stop(service);
    expect(readdirSync(rig.dataDir)).not.toContain(LOCK);

    for (const name of ["by-app", "by-service"]) await rm(join(rig.skills, name, NOTE));
    const after = await boot(rig, passphrase);
    expect(await trustOf(after)).toEqual({ "by-app": false, "by-service": false });
  }, 180_000);

  it("one that cannot take the lock records nothing, and says why in its own words", async () => {
    const rig = await makeRig();
    const passphrase = "zp-record-kept-busy";
    await stop(await boot(rig, passphrase));
    const enc = new EncryptedStore({ dataDir: rig.dataDir, passphrase });
    enc.verifyKeyAccess();
    const record = await ImportedSkillRecord.open(enc);
    const before = await readFile(join(rig.dataDir, RECORD));
    // Not a lock any program of hers makes: it is never taken over.
    await mkdir(join(rig.dataDir, LOCK));

    const refused = record.add([{ folder: "held-up", sha256: null }]);
    await expect(refused).rejects.toMatchObject({ code: "IMPORTED_SKILL_RECORD_BUSY" });
    await expect(refused).rejects.toThrow(/nothing was imported/);
    await expect(refused).rejects.not.toThrow(/encryption/);
    expect((await readFile(join(rig.dataDir, RECORD))).equals(before)).toBe(true);
    expect(record.isImported("held-up", "0".repeat(64))).toBe(false);
  }, 120_000);
});

import type * as NodeFsPromises from "node:fs/promises";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A profile restore writes the record of imported skills as the record here and the backup's
 * together. Another of her programs (an `astra import --target`, a second app) can record a
 * skill while the restore runs: before the restore writes the record, or while it does. Either
 * way that skill stays in the record, as every program of hers keeps what the others added:
 * the restore reads the record here again when it writes it, holding the record's lock.
 */

const race = vi.hoisted(() => ({
  /** The data folder restored over. */
  dataDir: "",
  /** Runs once, as the restore first makes its folder for copies of what it replaces. */
  beforeCopies: null as null | (() => Promise<void>),
  /** Runs once, as the restore puts the record of imported skills in place in the folder. */
  beforeRecordInPlace: null as null | (() => Promise<void>),
  /** Each folder made and file put in place while a hook waited: why one never ran. */
  seen: [] as string[],
  /**
   * A path as the hooks compare it: `/` for the separator, and on Windows in one case. The
   * restore names its paths in the system's own spelling, `C:\...\data\pre-restore-backups\...`
   * on Windows, where a hook that looked for `.../data/pre-restore-backups/` never ran.
   */
  comparable: (path: string): string => {
    const slashed = path.replace(/\\/g, "/");
    return process.platform === "win32" ? slashed.toLowerCase() : slashed;
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const inData = (rel: string): string => race.comparable(`${race.dataDir}/${rel}`);
  const mkdirHooked = (async (...args: Parameters<typeof actual.mkdir>) => {
    const hook = race.beforeCopies;
    if (hook) race.seen.push(`made ${String(args[0])}`);
    if (hook && race.comparable(String(args[0])).startsWith(inData("pre-restore-backups/"))) {
      race.beforeCopies = null;
      await hook();
    }
    return actual.mkdir(...args);
  }) as typeof actual.mkdir;
  const renameHooked: typeof actual.rename = async (from, to) => {
    const hook = race.beforeRecordInPlace;
    if (hook) race.seen.push(`put in place ${String(to)}`);
    if (hook && race.comparable(String(to)) === inData("skill-provenance.enc")) {
      race.beforeRecordInPlace = null;
      await hook();
    }
    return actual.rename(from, to);
  };
  return {
    ...actual,
    default: { ...actual, mkdir: mkdirHooked, rename: renameHooked },
    mkdir: mkdirHooked,
    rename: renameHooked,
  };
});

import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  ImportedSkillRecord,
  skillTextDigest,
  type ImportedSkillEntry,
} from "../src/core/importedSkillRecord.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const RECORD = "skill-provenance.enc";
const PASSPHRASE = "restore-record-race-pass";
const BACKUP_PASSPHRASE = "restore-record-race-backup";

const tempDirs: string[] = [];
const savedHome = process.env["HOME"];

afterEach(async () => {
  race.beforeCopies = null;
  race.beforeRecordInPlace = null;
  race.seen.length = 0;
  if (savedHome === undefined) Reflect.deleteProperty(process.env, "HOME");
  else process.env["HOME"] = savedHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface Rig {
  root: string;
  dataDir: string;
  archive: string;
}

/** A data folder with a record of imported skills, and a backup of it made before the race. */
async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-restore-record-race-"));
  tempDirs.push(root);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  process.env["HOME"] = home;
  const dataDir = join(root, "data");
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(root, "Documents", "Astra-Navi"),
    cacheDirOverride: join(root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: PASSPHRASE,
  });
  await daemon.start();
  await daemon.recordImportedSkills([{ folder: "in-the-backup", sha256: null }]);
  await daemon.stop();
  const archive = join(root, "before.anprof");
  await exportProfileBackup(dataDir, archive, {
    passphrase: BACKUP_PASSPHRASE,
    encryptedStore: new EncryptedStore({ dataDir, passphrase: PASSPHRASE }),
  });
  race.dataDir = await realpath(dataDir);
  return { root, dataDir, archive };
}

function store(rig: Rig): EncryptedStore {
  return new EncryptedStore({ dataDir: rig.dataDir, passphrase: PASSPHRASE });
}

/** Another program of hers recording `folder` as imported, the way each of them does. */
async function recordElsewhere(rig: Rig, folder: string): Promise<void> {
  const record = await ImportedSkillRecord.open(store(rig));
  await record.add([{ folder, sha256: null }]);
}

async function restore(rig: Rig): Promise<void> {
  const enc = store(rig);
  enc.verifyKeyAccess();
  await importProfileBackup(rig.archive, rig.dataDir, {
    passphrase: BACKUP_PASSPHRASE,
    targetEncryptedStore: enc,
  });
}

/**
 * Fails, saying so, when the other program never ran: then the restore was not raced at all,
 * and what the record holds after it shows nothing.
 */
function expectRaced(hook: unknown, when: string): void {
  expect(
    hook,
    `The race never ran: the restore did not ${when} in ${race.dataDir}. While it waited the restore did: ${race.seen.join("; ") || "nothing"}`,
  ).toBeNull();
}

async function recordedFolders(rig: Rig): Promise<string[]> {
  const parsed = JSON.parse((await store(rig).readEncrypted(RECORD)).toString("utf8")) as {
    skills: ImportedSkillEntry[];
  };
  return parsed.skills.map((entry) => entry.folder).sort();
}

describe("a restore and another program recording an imported skill at the same time", () => {
  it("keeps a skill recorded after the restore read the record, before it wrote it", async () => {
    const rig = await makeRig();
    race.beforeCopies = () => recordElsewhere(rig, "recorded-meanwhile");

    await restore(rig);

    expectRaced(race.beforeCopies, "make a folder for its copies under pre-restore-backups");
    expect(await recordedFolders(rig)).toEqual(["in-the-backup", "recorded-meanwhile"]);
    const record = await ImportedSkillRecord.open(store(rig));
    expect(record.isImported("recorded-meanwhile", skillTextDigest("any text"))).toBe(true);
  }, 120_000);

  it("keeps a skill another program records while the restore writes the record", async () => {
    const rig = await makeRig();
    let recording: Promise<void> | null = null;
    race.beforeRecordInPlace = async () => {
      recording = recordElsewhere(rig, "recorded-while-writing");
      // Given the time to finish, unless it has to wait for the restore to let the record go.
      await Promise.race([
        recording,
        new Promise((resolveWait) => setTimeout(resolveWait, 1500)),
      ]);
    };

    await restore(rig);
    expectRaced(race.beforeRecordInPlace, `put ${RECORD} in place`);
    expect(recording).not.toBeNull();
    await recording;

    expect(await recordedFolders(rig)).toEqual(["in-the-backup", "recorded-while-writing"]);
  }, 120_000);
});

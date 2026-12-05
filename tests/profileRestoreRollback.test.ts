import { spawn } from "node:child_process";
import type * as NodeFsPromises from "node:fs/promises";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { historyFile } from "../src/core/paths.ts";
import {
  exportProfileBackup,
  importProfileBackup,
  ProfileRestoreRollbackError,
  readPreRestoreBackupFile,
} from "../src/core/profileBackup.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { SNAPSHOT_KEY_FILE } from "../src/core/snapshotVault.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * The one file whose taking out is made to fail, as a full disk or a lost permission would
 * (moved, or removed once its sealed copy is kept); and one that cannot be put back while
 * the restore is being undone (moved back out of the snapshot folder, or written back).
 *
 * Files are found by the names in their path, split at either separator: the restore builds
 * its paths with the system's own (`\` on Windows), and a match on `/name` alone never fired
 * there, so the restore went through and these tests failed on Windows.
 */
const { failing, partsOf } = vi.hoisted(() => ({
  failing: { name: null as string | null, back: null as string | null, hits: 0 },
  partsOf: (path: unknown): string[] => String(path).split(/[\\/]+/),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFsPromises>();
  const named = (path: unknown, name: string | null): boolean =>
    name !== null && partsOf(path).at(-1) === name;
  const rename: typeof actual.rename = (from, to) => {
    if (named(from, failing.name)) {
      failing.hits += 1;
      return Promise.reject(new Error(`Simulated failure taking out "${failing.name}".`));
    }
    if (
      (named(from, failing.back) && partsOf(from).includes("pre-restore-backups")) ||
      (String(from).endsWith(".tmp") && named(to, failing.back))
    ) {
      return Promise.reject(new Error(`Simulated failure putting "${failing.back}" back.`));
    }
    return actual.rename(from, to);
  };
  const rm: typeof actual.rm = (path, options) => {
    if (named(path, failing.name)) {
      failing.hits += 1;
      return Promise.reject(new Error(`Simulated failure taking out "${failing.name}".`));
    }
    return actual.rm(path, options);
  };
  return { ...actual, default: { ...actual, rename, rm }, rename, rm };
});

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const PASSPHRASE = "restore-rollback-pass";

const dirs: string[] = [];
const holders: (() => Promise<void>)[] = [];

afterEach(async () => {
  failing.name = null;
  failing.back = null;
  failing.hits = 0;
  for (const stop of holders.splice(0)) await stop();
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
  it("makes its failure on Windows paths too (the injection is not tied to one separator)", () => {
    // As the restore names them on Windows and elsewhere.
    for (const path of [
      "C:\\Users\\someone\\AppData\\Local\\astra-navi\\zz-last.enc",
      "/home/someone/.local/share/astra-navi/zz-last.enc",
    ]) {
      expect(partsOf(path).at(-1)).toBe("zz-last.enc");
    }
    expect(
      partsOf("C:\\data\\pre-restore-backups\\r-0123\\traces.enc").includes("pre-restore-backups"),
    ).toBe(true);
  });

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
    ).rejects.toThrow(/Simulated failure taking out "zz-last\.enc"/);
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
    ).rejects.toThrow(/Simulated failure taking out "aa-first\.enc"/);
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
    expect(failure.message).toMatch(/Simulated failure taking out "zz-last\.enc"/);
    expect(failure.message).toMatch(/then failed for: traces\.enc\./);

    // The file is not lost: its sealed copy is where the error says, and opens to what it
    // held. All the rest is back.
    expect(failure.copiesIn).toHaveLength(1);
    const keptIn = failure.copiesIn[0] ?? "";
    expect(failure.message).toContain(keptIn);
    expect((await readPreRestoreBackupFile(encB, keptIn, "traces.enc")).toString("utf8")).toBe(
      "reply records",
    );
    const after = await filesOf(dirB);
    expect([...after.keys()].sort()).toEqual(
      [...before.keys(), SNAPSHOT_KEY_FILE].filter((name) => name !== "traces.enc").sort(),
    );
    for (const [name, bytes] of after) {
      if (name !== SNAPSHOT_KEY_FILE) expect(before.get(name)?.equals(bytes), name).toBe(true);
    }
  }, 120_000);
});

/**
 * Another of her programs with `file` open (her background service, an `astra` command): a
 * process of its own that opens it as they do, reads from it, and holds it until stopped.
 */
async function heldOpenElsewhere(file: string): Promise<() => Promise<void>> {
  const script = [
    'const { DatabaseSync } = require("node:sqlite");',
    "const db = new DatabaseSync(process.argv[1]);",
    'db.prepare("SELECT count(*) AS n FROM sqlite_master").get();',
    'process.stdout.write("open\\n");',
    'process.stdin.on("end", () => { db.close(); process.exit(0); });',
    "process.stdin.resume();",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", script, file], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (!stopped) child.stdin.end();
    stopped = true;
    await exited;
  };
  holders.push(stop);
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("exit", (code) => reject(new Error(`The holder exited early (${String(code)}).`)));
  });
  return stop;
}

describe("A restore over her records as another program or a cut-short stop left them", () => {
  it("is refused before anything is changed while another program has her records open", async () => {
    const { archive, dirB, encB } = await twoProfiles();
    const stopHolding = await heldOpenElsewhere(join(dirB, "her.db"));
    const before = await filesOf(dirB);

    await expect(
      importProfileBackup(archive, dirB, { passphrase: PASSPHRASE, targetEncryptedStore: encB }),
    ).rejects.toThrow(/open in another of her programs.*Nothing was changed/);

    const after = await filesOf(dirB);
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [name, bytes] of before) {
      expect(after.get(name)?.equals(bytes), name).toBe(true);
    }

    // Once that program has closed them the same restore goes through.
    await stopHolding();
    await importProfileBackup(archive, dirB, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: encB,
    });
    expect((await encB.readEncrypted("memory.enc")).toString("utf8")).toContain(
      "A note from the backup.",
    );
  }, 120_000);

  it("goes through when her records were left with their side files, and keeps them as they were", async () => {
    const { archive, dirB, encB } = await twoProfiles();
    // A stop cut short leaves a write-ahead log not yet folded into her.db.
    const writer = join(dirB, "..", "writer.db");
    await copyFile(join(dirB, "her.db"), writer);
    const open = new DatabaseSync(writer);
    open.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    open.exec("CREATE TABLE left_in_the_log (x); DROP TABLE left_in_the_log;");
    await copyFile(writer, join(dirB, "her.db"));
    await copyFile(`${writer}-wal`, join(dirB, "her.db-wal"));
    open.close();
    const before = await filesOf(dirB);
    expect(before.get("her.db-wal")?.length).toBeGreaterThan(0);

    const result = await importProfileBackup(archive, dirB, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: encB,
    });
    const keptIn = result.backupSnapshotDir ?? "";
    for (const name of ["her.db", "her.db-wal"]) {
      const kept = await readPreRestoreBackupFile(encB, keptIn, name);
      expect(kept.equals(before.get(name) ?? Buffer.alloc(0)), name).toBe(true);
    }
    expect((await encB.readEncrypted("memory.enc")).toString("utf8")).toContain(
      "A note from the backup.",
    );
  }, 120_000);

  it("is refused with every file as it was when her.db cannot be read as a database", async () => {
    const { archive, dirB, encB } = await twoProfiles();
    await writeFile(join(dirB, "her.db"), "these bytes are not a database at all".repeat(64));
    // SQLite removes a log it cannot use as it closes a database: the look must not.
    await writeFile(join(dirB, "her.db-wal"), "nor are these");
    const before = await filesOf(dirB);

    await expect(
      importProfileBackup(archive, dirB, { passphrase: PASSPHRASE, targetEncryptedStore: encB }),
    ).rejects.toThrow(/not a database/);
    const after = await filesOf(dirB);
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    for (const [name, bytes] of before) {
      expect(after.get(name)?.equals(bytes), name).toBe(true);
    }
  }, 120_000);
});

import { randomBytes } from "node:crypto";
import { copyFileSync, cpSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  EncryptedStore,
  KeyUnavailableError,
  SealedFieldRejectedError,
} from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { HerStore, LAYOUT_VERSION } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  allNeedles,
  auditHerDb,
  clockTimesIn,
  EXERCISE_CAN_RUN_HERE,
  exerciseDaemon,
  EXPECT_BACK,
  findCanaries,
  makeRig,
  newDaemon,
  notAnEnvelope,
  PROBE,
  readBack,
  type Exercised,
  type Rig,
} from "./helpers/zpDataDir.ts";

/**
 * her.db says nothing readable but its structure: when anything happened, what kind of
 * thing it was, which turn or device it came from are sealed in each row's `meta` or kept
 * as keyed digests. These tests hold that through the things that re-seal or move her data:
 * an older version's database brought forward, a change of key, a profile backup restored,
 * a key recovery, and a start that cannot unlock.
 *
 * `fixtures/layout5-data-dir` is a data folder exactly as the commit before layout 6 left
 * it (passphrase mode, so it opens anywhere): a real daemon of that commit, run through
 * `exerciseDaemon` of `helpers/zpDataDir.ts`, with the folders an older version kept
 * readable (`snapshots`, `workspaces`, `workflows`) left out. `made-with.json` holds what
 * only that run knew (ids, that install's sync device id).
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/layout5-data-dir", import.meta.url));
const FIXTURE_PASSPHRASE = "layout5-fixture-passphrase-not-a-secret";

/**
 * For a test that uses her through `exerciseDaemon`, which makes an isolated workspace: there is
 * no backend for one on Windows or macOS, so there it is skipped (see EXERCISE_CAN_RUN_HERE).
 */
const itExercised = it.skipIf(!EXERCISE_CAN_RUN_HERE);

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function boot(rig: Rig): Promise<AstraDaemon> {
  const daemon = newDaemon(rig);
  closers.push(() => daemon.stop());
  await daemon.start();
  return daemon;
}

/** A data folder she was used on, stopped; and what the exercise knew. */
async function usedDataDir(): Promise<{ rig: Rig; exercised: Exercised }> {
  const rig = await makeRig("astra-zp-rows-", dirs);
  const daemon = await boot(rig);
  const exercised = await exerciseDaemon(daemon, rig);
  expect(await readBack(daemon, exercised)).toEqual(EXPECT_BACK);
  await daemon.stop();
  return { rig, exercised };
}

/** Nothing readable in her.db: every column within its rule, no canary or clock time in its bytes. */
function expectHerDbSaysNothing(dataDir: string, exercised: Pick<Exercised, "needles">): void {
  const audit = auditHerDb(join(dataDir, "her.db"));
  expect(audit.problems).toEqual([]);
  expect(audit.checked["episodes"]).toBeGreaterThan(0);
  const needles = allNeedles({ ...exercised, snapshotId: "", overwritten: "", expectBack: NO_IDS });
  expect(findCanaries(dataDir, needles, (rel) => !/^her\.db/.test(rel))).toEqual([]);
  for (const name of ["her.db", "her.db-wal", "her.db-shm"]) {
    if (!existsSync(join(dataDir, name))) continue;
    expect(clockTimesIn(readFileSync(join(dataDir, name))), name).toEqual([]);
  }
}

const NO_IDS = { memoryId: "", episodeId: 0, orderId: "" };

function sealedMetaOf(dataDir: string): string[] {
  const db = new DatabaseSync(join(dataDir, "her.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT meta FROM episodes ORDER BY id").all() as { meta: string }[]).map(
      (row) => row.meta,
    );
  } finally {
    db.close();
  }
}

describe("her.db rows say nothing readable", () => {
  it("brings an older version's data folder (layout 5) to this layout once: the times, kinds and device ids it kept readable are sealed, gone from the file, and still hers", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-zp-layout5-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    cpSync(join(FIXTURE, "data"), dataDir, { recursive: true });
    await mkdir(join(root, "workspace"), { recursive: true });
    const madeWith = JSON.parse(readFileSync(join(FIXTURE, "made-with.json"), "utf8")) as Pick<
      Exercised,
      "needles" | "expectBack"
    >;

    // The fixture is what it says: an older layout, with the times and kinds readable.
    const before = new DatabaseSync(join(dataDir, "her.db"), { readOnly: true });
    expect(before.prepare("PRAGMA user_version").get()?.["user_version"]).toBe(5);
    before.close();
    const oldBytes = readFileSync(join(dataDir, "her.db"));
    expect(oldBytes.includes(Buffer.from(EXPECT_BACK.episode.at))).toBe(true);
    expect(oldBytes.includes(Buffer.from("contextual_event"))).toBe(true);
    expect(oldBytes.includes(Buffer.from(madeWith.needles[0] ?? "missing"))).toBe(true);
    expect(clockTimesIn(readFileSync(join(dataDir, "key-slots.json")))).not.toEqual([]);
    expect(clockTimesIn(readFileSync(join(dataDir, "startup-state.json")))).not.toEqual([]);

    const options = {
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "workspace"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: FIXTURE_PASSPHRASE,
    };
    const daemon = new AstraDaemon(options);
    closers.push(() => daemon.stop());
    await daemon.start();

    // Everything she had is still hers.
    expect(await readBack(daemon, madeWith)).toEqual(EXPECT_BACK);
    await daemon.stop();

    const after = new DatabaseSync(join(dataDir, "her.db"), { readOnly: true });
    expect(after.prepare("PRAGMA user_version").get()?.["user_version"]).toBe(LAYOUT_VERSION);
    after.close();
    expect(LAYOUT_VERSION).toBeGreaterThanOrEqual(6);
    // Nothing of what the old layout kept readable is left in the file, free pages included.
    expectHerDbSaysNothing(dataDir, madeWith);
    // The whole old database was set aside first, sealed; and the two files that are read
    // before her key no longer say when she was set up or last started.
    const backups = readdirSync(dataDir).filter((name) => name.startsWith("pre-migration."));
    expect(backups).toHaveLength(1);
    for (const name of backups) {
      expect(notAnEnvelope(readFileSync(join(dataDir, name)))).toBeNull();
      // Its name does not say when she was brought forward.
      expect(name).toMatch(/^pre-migration\.her-db\.[0-9a-f]{16}\.enc$/);
    }
    expect(readdirSync(dataDir).filter((name) => /\.bak$/.test(name))).toEqual([]);
    expect(clockTimesIn(readFileSync(join(dataDir, "key-slots.json")))).toEqual([]);
    expect(clockTimesIn(readFileSync(join(dataDir, "startup-state.json")))).toEqual([]);

    // Once: a second start changes no row and sets nothing more aside.
    const sealedOnce = sealedMetaOf(dataDir);
    const again = new AstraDaemon(options);
    closers.push(() => again.stop());
    await again.start();
    expect(await readBack(again, madeWith)).toEqual(EXPECT_BACK);
    await again.stop();
    expect(sealedMetaOf(dataDir)).toEqual(sealedOnce);
    expect(readdirSync(dataDir).filter((name) => name.startsWith("pre-migration."))).toEqual(
      backups,
    );
    expectHerDbSaysNothing(dataDir, madeWith);
  }, 180_000);

  it("does not bring an older database forward when it cannot first keep a copy of it as it was", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-zp-nobackup-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    cpSync(join(FIXTURE, "data"), dataDir, { recursive: true });
    const file = join(dataDir, "her.db");
    // With a write-ahead log beside it, as a stop that was cut short leaves one: the copy
    // is then read from a private temporary folder.
    copyFileSync(file, join(root, "writer.db"));
    const open = new DatabaseSync(join(root, "writer.db"));
    open.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
    open.exec("CREATE TABLE zp_probe (x); DROP TABLE zp_probe;");
    copyFileSync(join(root, "writer.db"), file);
    copyFileSync(join(root, "writer.db-wal"), `${file}-wal`);
    open.close();
    expect(statSync(`${file}-wal`).size).toBeGreaterThan(0);

    const enc = new EncryptedStore({ dataDir, passphrase: FIXTURE_PASSPHRASE });
    const layoutOf = (): unknown => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return db.prepare("PRAGMA user_version").get()?.["user_version"];
      } finally {
        db.close();
      }
    };
    const backups = (): string[] =>
      readdirSync(dataDir).filter((name) => name.startsWith("pre-migration."));

    // No temporary folder to be had: neither the look at the database nor the copy works.
    // (Node takes it from TMPDIR first elsewhere, but only from TEMP or TMP on Windows.)
    const noSuchFolder = join(root, "no-such-folder");
    const tmpNames = ["TMPDIR", "TEMP", "TMP"] as const;
    const tmpBefore = tmpNames.map((name) => process.env[name]);
    for (const name of tmpNames) process.env[name] = noSuchFolder;
    try {
      expect(tmpdir()).toBe(noSuchFolder);
      expect(() => new HerStore(file, { encryptedStore: enc })).toThrow();
    } finally {
      for (const [i, name] of tmpNames.entries()) {
        const before = tmpBefore[i];
        if (before === undefined) Reflect.deleteProperty(process.env, name);
        else process.env[name] = before;
      }
    }
    // Refused, and still the older layout with its columns: nothing was dropped.
    expect(layoutOf()).toBe(5);
    expect(backups()).toEqual([]);
    const still = new DatabaseSync(file, { readOnly: true });
    expect(() => still.prepare("SELECT at FROM turns LIMIT 1").all()).not.toThrow();
    still.close();

    // With somewhere to make the copy, it is brought forward, behind a sealed copy.
    const store = new HerStore(file, { encryptedStore: enc });
    store.close();
    expect(layoutOf()).toBe(LAYOUT_VERSION);
    expect(backups()).toHaveLength(1);
  }, 120_000);

  it("finds a new episode among the newest when it takes the row id of one that was deleted", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-zp-episodes-"));
    dirs.push(root);
    const enc = new EncryptedStore({ dataDir: root, passphrase: "zp-episodes-not-a-secret" });
    const store = new HerStore(join(root, "her.db"), { encryptedStore: enc });
    closers.push(() => store.close());
    const graph = new EpisodicGraph(store);
    const record = (at: string, summary: string): number =>
      graph.recordEpisode({
        at,
        kind: "contextual_event",
        contextBucket: "morning:coding:kate",
        activeApp: "kate",
        mode: "coding",
        summary,
      });
    // More than the 500 newest she looks among, and then one that happened long before
    // them but was written last: it has the highest row id and is not among the newest.
    const day = Date.parse("2031-03-01T00:00:00.000Z");
    store.together(() => {
      for (let i = 0; i < 500; i += 1) {
        record(new Date(day + i * 60_000).toISOString(), `episode ${i}`);
      }
    });
    const longAgo = record("2030-01-01T00:00:00.000Z", "long ago, written last");
    const newest = (reader: EpisodicGraph): string | undefined =>
      reader.queryEpisodes({ limit: 1 })[0]?.summary;
    const other = new EpisodicGraph(store);
    expect(newest(graph)).toBe("episode 499");
    expect(newest(other)).toBe("episode 499");

    // It goes, and the next episode is given its row id: that one is the newest of all.
    expect(graph.deleteEpisode(longAgo)).toBe(true);
    expect(record("2031-06-01T00:00:00.000Z", "latest")).toBe(longAgo);
    expect(newest(graph)).toBe("latest");
    // The same for another reader of the same database, which did not see the delete.
    expect(newest(other)).toBe("latest");
  }, 60_000);

  it("refuses an episode whose sealed meta was emptied instead of reading it as one that still stands", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-zp-emptied-"));
    dirs.push(root);
    const enc = new EncryptedStore({ dataDir: root, passphrase: "zp-emptied-not-a-secret" });
    const store = new HerStore(join(root, "her.db"), { encryptedStore: enc });
    closers.push(() => store.close());
    const graph = new EpisodicGraph(store);
    const id = graph.recordEpisode({
      at: "2031-03-01T10:00:00.000Z",
      kind: "contextual_event",
      contextBucket: "morning:coding:kate",
      activeApp: "kate",
      mode: "coding",
      summary: "set aside later",
    });
    const correction = graph.recordEpisode({
      at: "2031-03-01T11:00:00.000Z",
      kind: "contextual_event",
      contextBucket: "morning:coding:kate",
      activeApp: "kate",
      mode: "coding",
      summary: "what replaced it",
    });
    graph.invalidateEpisode(id, correction);
    expect(graph.listActive().map((episode) => episode.id)).toEqual([correction]);

    // Someone with the file empties the row's meta, where "set aside" is kept.
    store.run("UPDATE episodes SET meta = '' WHERE id = ?", id);
    expect(() => graph.listActive()).toThrow(SealedFieldRejectedError);
    expect(() => graph.getEpisode(id)).toThrow(SealedFieldRejectedError);
  });

  itExercised(
    "keeps every row readable to her, and to no one else, after the key is changed",
    async () => {
      const { rig, exercised } = await usedDataDir();
      const sealedBefore = sealedMetaOf(rig.dataDir);
      const oldKeys = [...rig.keyring.map.values()].map((key) => Buffer.from(key));

      const enc = new EncryptedStore({
        dataDir: rig.dataDir,
        keyring: rig.keyring,
        secretBackend: PROBE,
      });
      const rotated = await enc.rotateKey(randomBytes(32));
      expect(rotated.rotatedFiles).toBeGreaterThan(0);

      // Every row's `meta` was sealed again: none is the ciphertext it was.
      const sealedAfter = sealedMetaOf(rig.dataDir);
      expect(sealedAfter).toHaveLength(sealedBefore.length);
      expect(sealedAfter.filter((meta) => sealedBefore.includes(meta))).toEqual([]);
      expectHerDbSaysNothing(rig.dataDir, exercised);
      // The key that was replaced opens none of it.
      for (const old of oldKeys) {
        const stale = new EncryptedStore({ dataDir: rig.dataDir, key: old });
        expect(() => stale.unsealField(sealedAfter[0] ?? "", "meta:episodes:1")).toThrow();
      }

      const again = await boot(rig);
      expect(await readBack(again, exercised)).toEqual(EXPECT_BACK);
      await again.stop();
      expectHerDbSaysNothing(rig.dataDir, exercised);
    },
    180_000,
  );

  itExercised(
    "comes back whole from a profile backup restored on another machine's key",
    async () => {
      const { rig, exercised } = await usedDataDir();
      const archive = join(rig.root, "profile.anprof");
      await exportProfileBackup(rig.dataDir, archive, {
        passphrase: "zp-rows-backup-pass",
        encryptedStore: new EncryptedStore({
          dataDir: rig.dataDir,
          keyring: rig.keyring,
          secretBackend: PROBE,
        }),
      });
      // The archive is one sealed file: nothing of her.db's rows is readable in it either.
      const archiveBytes = readFileSync(archive);
      for (const text of [
        EXPECT_BACK.episode.at,
        "contextual_event",
        EXPECT_BACK.memoryNamespace,
      ]) {
        expect(archiveBytes.includes(Buffer.from(text)), text).toBe(false);
      }

      const other = await makeRig("astra-zp-rows-b-", dirs);
      const encB = new EncryptedStore({
        dataDir: other.dataDir,
        keyring: other.keyring,
        secretBackend: PROBE,
      });
      encB.verifyKeyAccess();
      await importProfileBackup(archive, other.dataDir, {
        passphrase: "zp-rows-backup-pass",
        targetEncryptedStore: encB,
      });
      expectHerDbSaysNothing(other.dataDir, exercised);

      const restored = await boot(other);
      expect(await readBack(restored, exercised)).toEqual(EXPECT_BACK);
      await restored.stop();
      expectHerDbSaysNothing(other.dataDir, exercised);
    },
    180_000,
  );

  itExercised(
    "comes back whole after her data is recovered with the recovery key on an empty keyring",
    async () => {
      const rig = await makeRig("astra-zp-rows-", dirs);
      const daemon = await boot(rig);
      const recoveryKey = daemon.getEncryptedStore()?.takePendingRecoveryKey();
      if (!recoveryKey) throw new Error("The first start made no recovery key.");
      const exercised = await exerciseDaemon(daemon, rig);
      await daemon.stop();

      rig.keyring.map.clear();
      await recoverEncryptedStoreAccess({
        dataDir: rig.dataDir,
        recoveryKey,
        keyring: rig.keyring,
        secretBackend: PROBE,
      });

      const again = await boot(rig);
      expect(await readBack(again, exercised)).toEqual(EXPECT_BACK);
      await again.stop();
      expectHerDbSaysNothing(rig.dataDir, exercised);
    },
    180_000,
  );

  itExercised(
    "fails closed and changes no byte of her.db when her data cannot be unlocked",
    async () => {
      const { rig, exercised } = await usedDataDir();
      const bytesBefore = readFileSync(join(rig.dataDir, "her.db"));
      const filesBefore = readdirSync(rig.dataDir).sort();

      rig.keyring.map.clear();
      const locked = newDaemon(rig);
      closers.push(() => locked.stop());
      await expect(locked.start()).rejects.toBeInstanceOf(KeyUnavailableError);
      expect(locked.getStore()).toBeNull();
      expect(readFileSync(join(rig.dataDir, "her.db")).equals(bytesBefore)).toBe(true);
      expect(readdirSync(rig.dataDir).sort()).toEqual(filesBefore);
      expectHerDbSaysNothing(rig.dataDir, exercised);
    },
    180_000,
  );
});

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HerStore } from "../src/core/store.ts";
import { APP_HER_STORE_OPEN, AstraDaemon } from "../src/daemon/runtime.ts";
import { findCanaries, makeRig, PROBE, textNeedles, type Rig } from "./helpers/zpDataDir.ts";

/**
 * When her.db is sealed (an older or plain file, opened with her key), the pages its rows had
 * before, and the free pages an older version left without overwriting what it deleted, are
 * cleared out by a vacuum. Until that vacuum has finished, those pages can still be read. So it
 * is owed until done: noted in her.db when the rows are sealed, and run at every open until it
 * finishes. A vacuum that cannot finish (the disk is full, another program is reading her.db)
 * leaves it owed for the next open and does not stop her starting.
 */

const VACUUM_OWED = "vacuum-owed";

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const KEPT = "OwedVacuumKeptTurnCanaryOsprey4471";
const DELETED = "OwedVacuumDeletedTurnCanaryKestrel4472";

/**
 * An older version's her.db, never sealed: a plain turn, and turns deleted before deleting
 * overwrote what it removed, so their words are still in the file's free pages.
 */
async function olderPlainHerDb(rig: Rig): Promise<string> {
  await mkdir(rig.dataDir, { recursive: true });
  const file = join(rig.dataDir, "her.db");
  new HerStore(file).close();
  const old = new DatabaseSync(file);
  old.exec("PRAGMA secure_delete = OFF");
  const insert = old.prepare("INSERT INTO turns (said, reply, meta) VALUES (?, ?, ?)");
  const meta = JSON.stringify({ at: "2026-01-01T00:00:07Z", outside: 0 });
  for (let i = 0; i < 40; i += 1) insert.run(`${DELETED}_${i}`, "ok", meta);
  old.exec("DELETE FROM turns");
  insert.run(KEPT, "ok", meta);
  old.close();
  return file;
}

type HerStoreOpening = { yielding?: boolean; waitMs?: number } | undefined;

/** Her daemon on `rig`, opening her.db as the command and the service do, or as the app does. */
function boot(rig: Rig, herStoreOpen: HerStoreOpening): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring: rig.keyring,
    secretBackend: PROBE,
    ...(herStoreOpen ? { herStoreOpen } : {}),
  });
  cleanups.push(() => daemon.stop());
  return daemon;
}

/** SQLite's answer when there is no room for the copy a vacuum makes. */
function diskFull(): Error {
  return Object.assign(new Error("database or disk is full"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 13,
    errstr: "database or disk is full",
  });
}

/** Every VACUUM run while this is in place fails as on a full disk. Returns how many were refused. */
function refuseVacuums(): { readonly refused: number; stop(): void } {
  const realExec = DatabaseSync.prototype.exec;
  let refused = 0;
  const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
    this: DatabaseSync,
    sql: string,
  ): void {
    if (sql.trim().toUpperCase() === "VACUUM") {
      refused += 1;
      throw diskFull();
    }
    realExec.call(this, sql);
  });
  return {
    get refused() {
      return refused;
    },
    stop: () => spy.mockRestore(),
  };
}

/** Holds a reader's view of her.db, taken now, until `release`: it keeps a vacuum from finishing. */
function readHerDb(dataDir: string): { release: () => void } {
  const reader = new DatabaseSync(join(dataDir, "her.db"));
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM sqlite_master").get();
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    reader.exec("COMMIT");
    reader.close();
  };
  cleanups.push(release);
  return { release };
}

const WAYS: [string, HerStoreOpening][] = [
  ["as the command and the service start her", undefined],
  ["as the app starts her", APP_HER_STORE_OPEN],
];

describe("the vacuum that clears what sealing left is owed until it is done", () => {
  for (const [how, opening] of WAYS) {
    it(`a vacuum that failed when her.db was sealed is run at the next start, ${how}`, async () => {
      const rig = await makeRig("astra-vacuum-owed-", dirs);
      await olderPlainHerDb(rig);
      const needles = textNeedles([KEPT, DELETED]);
      // Control: both are readable in the file before she starts.
      expect(findCanaries(rig.dataDir, needles)).toEqual([`her.db: ${KEPT}`, `her.db: ${DELETED}`]);

      // The first start seals her.db, and its vacuum fails as on a full disk.
      const refusing = refuseVacuums();
      const first = boot(rig, opening);
      const firstStart = await first.start().then(
        () => "started",
        (error: unknown) => error,
      );
      refusing.stop();
      const owedAfterFirst = first.getStore()?.wasBroughtOver(VACUUM_OWED) ?? null;
      await first.stop();

      // The next start runs it.
      const second = boot(rig, opening);
      await second.start();
      const store = second.getStore();
      expect(findCanaries(rig.dataDir, needles)).toEqual([]);
      expect(store?.one<{ freelist_count: number }>("PRAGMA freelist_count")?.freelist_count).toBe(
        0,
      );
      expect(store?.wasBroughtOver(VACUUM_OWED)).toBe(false);
      await second.stop();
      expect(findCanaries(rig.dataDir, needles)).toEqual([]);

      // The failed vacuum did not stop the first start, and left the vacuum owed.
      expect(refusing.refused).toBeGreaterThan(0);
      expect(firstStart).toBe("started");
      expect(owedAfterFirst).toBe(true);
    }, 180_000);
  }

  it("a vacuum another program keeps from finishing does not stop the app starting, and is owed", async () => {
    const rig = await makeRig("astra-vacuum-owed-", dirs);
    await olderPlainHerDb(rig);
    const needles = textNeedles([KEPT, DELETED]);
    const { release } = readHerDb(rig.dataDir);

    // The app starts her while another program is reading her.db: the vacuum after sealing
    // cannot finish. She waits for it as for anything else, and then starts without it.
    const first = boot(rig, { ...APP_HER_STORE_OPEN, waitMs: 2_000 });
    await first.start();
    expect(first.getStore()?.wasBroughtOver(VACUUM_OWED)).toBe(true);
    release();
    await sleep(100);
    await first.stop();

    const second = boot(rig, undefined);
    await second.start();
    const store = second.getStore();
    expect(store?.one<{ freelist_count: number }>("PRAGMA freelist_count")?.freelist_count).toBe(0);
    expect(store?.wasBroughtOver(VACUUM_OWED)).toBe(false);
    expect(findCanaries(rig.dataDir, needles)).toEqual([]);
  }, 180_000);
});

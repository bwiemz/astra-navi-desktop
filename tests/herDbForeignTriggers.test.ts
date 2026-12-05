import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { HerStore } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { makeRig, PROBE, type Rig } from "./helpers/zpDataDir.ts";

/**
 * She makes no triggers in her.db. One put there by something else (a program, or a person
 * with the folder but not her key) can keep a write from landing without an error:
 * `RAISE(IGNORE)` on the notes that say an upgrade is done would have the upgrade run, and
 * sign what it finds, at every start. Every trigger is dropped when her.db opens, before
 * anything is written.
 */

const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function boot(rig: Rig): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring: rig.keyring,
    secretBackend: PROBE,
  });
  cleanups.push(() => daemon.stop());
  return daemon;
}

function triggersIn(file: string): string[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all() as {
        name: string;
      }[]
    ).map((row) => row.name);
  } finally {
    db.close();
  }
}

function notesIn(file: string): string[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare("SELECT what FROM brought_over").all() as { what: string }[]).map(
      (row) => row.what,
    );
  } finally {
    db.close();
  }
}

describe("triggers in her.db", () => {
  it("are dropped before anything is written, so every note of an upgrade lands", async () => {
    const rig = await makeRig("astranavi-triggers-", dirs);
    await mkdir(rig.dataDir, { recursive: true });
    const file = join(rig.dataDir, "her.db");
    // An older version's plain her.db, which the first start seals and notes as done.
    new HerStore(file).close();
    const old = new DatabaseSync(file);
    old
      .prepare("INSERT INTO turns (said, reply, meta) VALUES (?, ?, ?)")
      .run("an older turn", "ok", JSON.stringify({ at: "2026-01-01T00:00:07Z", outside: 0 }));
    old.exec(`CREATE TRIGGER "keep ""notes"" out" BEFORE INSERT ON brought_over
      BEGIN SELECT RAISE(IGNORE); END`);
    old.exec(`CREATE TRIGGER skip_marks BEFORE UPDATE ON brought_over
      BEGIN SELECT RAISE(IGNORE); END`);
    old.close();
    expect(triggersIn(file)).toHaveLength(2);

    const daemon = boot(rig);
    await daemon.start();
    await daemon.stop();

    expect(triggersIn(file)).toEqual([]);
    expect(notesIn(file).length).toBeGreaterThan(0);

    // A second start finds nothing to drop and nothing left to do.
    const again = boot(rig);
    await again.start();
    await again.stop();
    expect(triggersIn(file)).toEqual([]);
  }, 60_000);
});

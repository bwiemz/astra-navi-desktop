import { cpSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { LAYOUT_VERSION } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  auditHerDb,
  EXPECT_BACK,
  notAnEnvelope,
  readBack,
  type Exercised,
} from "./helpers/zpDataDir.ts";

/**
 * Bringing an older her.db forward and sealing what that makes are one transaction. Layout 6
 * folds what a row said (when, what kind, which turn) into a new `meta` column with plain SQL,
 * and only the sealing after it makes that column unreadable: committed apart, a start cut
 * short between the two (a crash, a power cut, a row that will not open) would leave a file
 * of the new layout with those columns in plain text, until a later start sealed them.
 *
 * The stand-in for a start cut short is a row that will not open (a turn holding another
 * turn's sealed words, as damage can leave it): the sealing stops at it.
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/layout5-data-dir", import.meta.url));
const FIXTURE_PASSPHRASE = "layout5-fixture-passphrase-not-a-secret";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function daemonOn(root: string, dataDir: string): AstraDaemon {
  return new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: join(root, "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: FIXTURE_PASSPHRASE,
  });
}

function layoutOf(file: string): { version: number; turnColumns: string[] } {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      version: Number(db.prepare("PRAGMA user_version").get()?.["user_version"] ?? -1),
      turnColumns: (db.prepare("PRAGMA table_info(turns)").all() as { name: string }[]).map(
        (column) => column.name,
      ),
    };
  } finally {
    db.close();
  }
}

describe("bringing an older her.db forward", () => {
  it("never commits the new layout before what it made readable is sealed: a start cut short leaves the file as it was", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-herdb-atomic-"));
    dirs.push(root);
    const dataDir = join(root, "data");
    cpSync(join(FIXTURE, "data"), dataDir, { recursive: true });
    await mkdir(join(root, "workspace"), { recursive: true });
    const file = join(dataDir, "her.db");
    const before = layoutOf(file);
    expect(before.version).toBe(5);

    // One turn holds another's sealed words: sealing stops there, after step 6 has run.
    const raw = new DatabaseSync(file);
    const kept = raw.prepare("SELECT said FROM turns WHERE id = 4").get() as { said: string };
    raw.prepare("UPDATE turns SET said = (SELECT said FROM turns WHERE id = 3) WHERE id = 4").run();
    raw.close();

    const cutShort = daemonOn(root, dataDir);
    await expect(cutShort.start()).rejects.toThrow();
    await cutShort.stop().catch(() => undefined);

    // Nothing of the new layout was committed: no plain `meta`, the older columns as they were.
    expect(layoutOf(file)).toEqual(before);
    // And a sealed copy of it as it was had been set aside before anything was tried.
    const backups = readdirSync(dataDir).filter((name) => name.startsWith("pre-migration."));
    expect(backups.length).toBeGreaterThan(0);
    for (const name of backups) expect(notAnEnvelope(readFileSync(join(dataDir, name)))).toBeNull();

    // Once the row is mended, the next start brings it forward and seals it, all of it hers.
    const mend = new DatabaseSync(file);
    mend.prepare("UPDATE turns SET said = ? WHERE id = 4").run(kept.said);
    mend.close();
    const madeWith = JSON.parse(readFileSync(join(FIXTURE, "made-with.json"), "utf8")) as Pick<
      Exercised,
      "expectBack"
    >;
    const daemon = daemonOn(root, dataDir);
    try {
      await daemon.start();
      expect(await readBack(daemon, madeWith)).toEqual(EXPECT_BACK);
    } finally {
      await daemon.stop();
    }
    expect(layoutOf(file).version).toBe(LAYOUT_VERSION);
    expect(auditHerDb(file).problems).toEqual([]);
  }, 180_000);
});

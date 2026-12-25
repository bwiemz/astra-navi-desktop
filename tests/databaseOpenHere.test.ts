import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withSqliteProbeHandle } from "../src/core/cryptoPrimitives.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { HerStore } from "../src/core/store.ts";

/**
 * Whether her key is there, and whether it is hers, is asked at every start by a dozen parts of
 * her and by many requests, and looks into her.db. While she has her.db open that look goes to
 * the file itself; it used to copy the whole file each time.
 */

let dir: string;
let file: string;
let enc: EncryptedStore;
let db: HerStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-open-here-"));
  file = join(dir, "her.db");
  enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  db = await HerStore.open(file, { encryptedStore: enc });
  addRow("first");
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

function addRow(id: string): void {
  db.run(
    "INSERT INTO owner_rules (id, text, meta) VALUES (?, ?, '')",
    id,
    enc.sealField(id, `owner_rule:${id}:text`),
  );
}

/** Which file a look reads, and the rows it sees. */
function look(): { at: string; ids: string[] } {
  const probe = withSqliteProbeHandle(file, (seen) => ({
    at: String(seen.prepare("PRAGMA database_list").get()?.["file"]),
    ids: seen
      .prepare("SELECT id FROM owner_rules ORDER BY id")
      .all()
      .map((row) => String(row["id"])),
  }));
  if (!probe.ok) throw probe.error;
  return probe.value;
}

/** The locks on the file, without the number each has in the list: other programs' locks move it. */
const lockedParts = (): string[] =>
  readFileSync("/proc/locks", "utf8")
    .split("\n")
    .filter((line) => line.includes(`:${statSync(file).ino} `))
    .map((line) => line.replace(/^\d+: /, ""));

describe("a look into her.db while she has it open", () => {
  it("reads the file itself, with what is still in its log, and changes neither", () => {
    const files = [file, `${file}-wal`];
    const before = files.map((name) => readFileSync(name));
    expect(before[1]?.length).toBeGreaterThan(0);
    const seen = look();
    expect(statSync(seen.at).ino).toBe(statSync(file).ino);
    expect(seen.ids).toEqual(["first"]);
    expect(enc.getKeyStatus().existingCiphertextFiles).toContain("her.db");
    expect(enc.verifyKeyAccess().available).toBe(true);
    expect(files.map((name) => readFileSync(name))).toEqual(before);
    addRow("second");
    expect(look().ids).toEqual(["first", "second"]);
  });

  it("does not see what may still be taken back", () => {
    expect(() =>
      db.together(() => {
        addRow("second");
        expect(look().ids).toEqual(["first"]);
        throw new Error("taken back");
      }),
    ).toThrow("taken back");
    expect(look().ids).toEqual(["first"]);
  });

  it("still refuses a key that is not hers", () => {
    const other = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    expect(() => other.verifyKeyAccess()).toThrow();
  });

  it.runIf(existsSync("/proc/locks"))("leaves SQLite's lock on the file in place", (context) => {
    const held = lockedParts();
    // Some containers show no locks at all.
    if (held.length === 0) context.skip();
    enc.getKeyStatus();
    enc.verifyKeyAccess();
    expect(lockedParts()).toEqual(held);
  });
});

describe("a look into a her.db that she does not have open", () => {
  it("reads the log a crash left from a copy, and leaves both files as they are", () => {
    // Closed as a crash leaves it: the log full, nobody at it. SQLite would empty it.
    const log = readFileSync(`${file}-wal`);
    const main = readFileSync(file);
    db.close();
    writeFileSync(file, main);
    writeFileSync(`${file}-wal`, log);
    const seen = look();
    expect(seen.ids).toEqual(["first"]);
    // The copy it read is gone again.
    expect(existsSync(seen.at)).toBe(false);
    expect(readFileSync(`${file}-wal`)).toEqual(log);
    expect(readFileSync(file)).toEqual(main);
  });

  it("does not take a file put in its place for the one she has open", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "astra-open-other-"));
    try {
      const other = join(elsewhere, "her.db");
      const plain = new DatabaseSync(other);
      plain.exec("CREATE TABLE owner_rules (id TEXT); INSERT INTO owner_rules VALUES ('other')");
      plain.close();
      // Windows does not let an open file be replaced.
      if (process.platform === "win32") return;
      renameSync(other, file);
      // The copy it read is gone again.
      expect(existsSync(look().at)).toBe(false);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });
});

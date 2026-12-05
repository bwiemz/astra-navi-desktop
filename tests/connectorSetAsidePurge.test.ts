import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EmailConnector } from "../src/core/memoryConnectors/index.ts";
import { KEYED_DIGEST_PREFIX, lookupKey, sealMeta } from "../src/core/sealedColumns.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { auditHerDb, makeRig, newDaemon, PROBE, rpc, type Rig } from "./helpers/zpDataDir.ts";

/**
 * When connector item ids were changed, an item that did not open was set aside, sealed, in
 * `connector_items_set_aside`, with the keyed digest of its connector's kind when that could be
 * told and with none when it could not. A request to forget has to reach every row that may
 * hold what it names: a row whose connector cannot be told may be any connector's, so purging
 * any connector deletes it, along with that connector's own; an item forgotten by an id it had
 * before goes from there too; and all of them can be counted and deleted on their own. What is
 * deleted is in no file afterwards: not in her.db, nor in its side files.
 */

const dirs: string[] = [];
const daemons: AstraDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function boot(rig: Rig): Promise<AstraDaemon> {
  const daemon = newDaemon(rig);
  daemons.push(daemon);
  await daemon.start();
  return daemon;
}

function encOf(rig: Rig): EncryptedStore {
  return new EncryptedStore({ dataDir: rig.dataDir, keyring: rig.keyring, secretBackend: PROBE });
}

/** Ids older versions gave items, each in a row that will not open when it is moved. */
const OLD = {
  email: "conn-email-0123456789ab",
  chat: "conn-chat-89abcdef0123",
  /** Keyed with its kind, as the version before kept it; forgotten by this id later. */
  chatKinded: "conn-chat-k0123456789abcdef01234567",
  /** No digest at all: which connector read it cannot be told. */
  blank: "conn-4567890abcde",
  /** A digest that names none of her connectors. */
  foreign: "conn-fedcba987654",
  /** Kept aside already, under a digest made with a content key she no longer has. */
  stale: "conn-email-k76543210fedcba9876543210",
} as const;
type Old = keyof typeof OLD;

interface SetAsideRow {
  id: string;
  sourceKind: string;
  row: string;
  keptId: string;
}

/** Every set-aside row, read straight from the file, each opened with `enc`. */
function setAsideRows(dataDir: string, enc: EncryptedStore): SetAsideRow[] {
  const db = new DatabaseSync(join(dataDir, "her.db"), { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE name = ?").get(TABLE)) return [];
    return (
      db.prepare(`SELECT id, source_kind, row FROM ${TABLE} ORDER BY id`).all() as {
        id: string;
        source_kind: string;
        row: string;
      }[]
    ).map((row) => ({
      id: row.id,
      sourceKind: row.source_kind,
      row: row.row,
      keptId: (
        JSON.parse(enc.unsealField(row.row, `connector_set_aside:${row.id}`)) as { id: string }
      ).id,
    }));
  } finally {
    db.close();
  }
}
const TABLE = "connector_items_set_aside";

/** Which of `needles` are still in her.db or either of its side files, byte for byte. */
function traces(dataDir: string, needles: readonly string[]): string[] {
  const found: string[] = [];
  for (const name of ["her.db", "her.db-wal", "her.db-shm"]) {
    const file = join(dataDir, name);
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    for (const needle of needles) {
      if (needle !== "" && bytes.includes(Buffer.from(needle))) found.push(`${name}: ${needle}`);
    }
  }
  return found;
}

/**
 * What a deleted row may leave behind: its id and a run of its sealed value, and its digest
 * when no row still kept shares it.
 */
function rowNeedles(row: SetAsideRow, withDigest = true): string[] {
  const middle = Math.floor(row.row.length / 2);
  return [row.id, row.row.slice(middle, middle + 48), ...(withDigest ? [row.sourceKind] : [])];
}

/**
 * A data folder in which an email was read, and then, as an upgrade left them, the items of
 * `OLD` set aside: two of a connector she can tell (email, chat), two whose connector cannot be
 * told, and one kept under a digest from a content key that is gone. Returns the email's item
 * id and the set-aside rows by the old id each holds.
 */
async function folderWithSetAside(
  rig: Rig,
): Promise<{ emailItem: string; rows: Record<Old, SetAsideRow> }> {
  const srcDir = join(rig.root, "src");
  await mkdir(srcDir, { recursive: true });
  const path = join(srcDir, "plan.eml");
  await writeFile(
    path,
    "From: alice@local.test\r\nSubject: Plan\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n\r\nThe SetAsideCanaryPlan plan.",
  );
  expect((await new EmailConnector({ sources: [path] }).ingest()).records).toHaveLength(1);
  const first = await boot(rig);
  await rpc(first, "connectors.enable", {
    kind: "email",
    scopePromptConfirmed: true,
    sources: [path],
  });
  await rpc(first, "connectors.ingest", { kind: "email" });
  const emailItem = first.getStore()?.one<{ id: string }>("SELECT id FROM connector_items")?.id;
  if (!emailItem) throw new Error("the email was not read");
  await first.stop();

  const enc = encOf(rig);
  const db = new DatabaseSync(join(rig.dataDir, "her.db"));
  try {
    const insert = db.prepare(
      "INSERT INTO connector_items (id, source_kind, source_uri, title, text, tags_json, metadata_json, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    const digests: Record<Exclude<Old, "stale">, string> = {
      email: lookupKey(enc, "connector-kind", "email"),
      chat: lookupKey(enc, "connector-kind", "chat"),
      chatKinded: lookupKey(enc, "connector-kind", "chat"),
      blank: "",
      foreign: lookupKey(enc, "connector-kind", "fax"),
    };
    for (const [name, digest] of Object.entries(digests) as [Exclude<Old, "stale">, string][]) {
      const id = OLD[name];
      // Readable to her, but its `meta` is another row's: it cannot be moved, so it is set aside.
      insert.run(
        id,
        digest,
        enc.sealField(`mail://sent/${name}`, `conn:${id}:source_uri`),
        "",
        enc.sealField(`What the user wrote, ${name}`, `conn:${id}:text`),
        enc.sealField("[]", `conn:${id}:tags`),
        enc.sealField("{}", `conn:${id}:metadata`),
        sealMeta(enc, "connector_items", ["another-row"], {}),
      );
    }
    db.exec(
      `CREATE TABLE IF NOT EXISTS ${TABLE} (id TEXT PRIMARY KEY, source_kind TEXT NOT NULL DEFAULT '', row TEXT NOT NULL)`,
    );
    const staleId = `sa-${randomBytes(8).toString("hex")}`;
    db.prepare(`INSERT INTO ${TABLE} (id, source_kind, row) VALUES (?, ?, ?)`).run(
      staleId,
      `${KEYED_DIGEST_PREFIX}${randomBytes(32).toString("hex")}`,
      enc.sealField(
        JSON.stringify({
          id: OLD.stale,
          columns: { text: { plain: "What the user wrote, stale" } },
        }),
        `connector_set_aside:${staleId}`,
      ),
    );
    db.prepare("DELETE FROM brought_over WHERE what LIKE 'connector-ids:%'").run();
  } finally {
    db.close();
  }
  // This start moves the ids; the five that do not open are set aside beside the sixth.
  const moving = await boot(rig);
  await moving.stop();

  const rows = Object.fromEntries(
    setAsideRows(rig.dataDir, encOf(rig)).map((row) => {
      const name = (Object.keys(OLD) as Old[]).find((key) => OLD[key] === row.keptId);
      if (!name) throw new Error(`unexpected set-aside row for ${row.keptId}`);
      return [name, row];
    }),
  ) as Record<Old, SetAsideRow>;
  expect(Object.keys(rows).sort()).toEqual((Object.keys(OLD) as Old[]).sort());
  // As the upgrade keeps them: a connector she can tell by its digest, the others by none.
  expect(rows.email.sourceKind).toBe(lookupKey(enc, "connector-kind", "email"));
  expect(rows.chat.sourceKind).toBe(lookupKey(enc, "connector-kind", "chat"));
  expect(rows.blank.sourceKind).toBe("");
  expect(rows.foreign.sourceKind).toBe("");
  return { emailItem, rows };
}

async function cli(rig: Rig, args: string[]): Promise<{ code: number; out: string }> {
  let out = "";
  const code = await runCli([...args, "--standalone"], {
    stdout: { write: (s) => void (out += s) },
    stderr: { write: (s) => void (out += s) },
    createDaemon: () => newDaemon(rig),
  });
  return { code, out };
}

const keptIds = (rig: Rig): string[] =>
  setAsideRows(rig.dataDir, encOf(rig))
    .map((row) => row.keptId)
    .sort();

describe("what was set aside from connectors can be forgotten", () => {
  it("purging one connector deletes its set-aside rows and every one whose connector cannot be told, leaving no trace in her.db or its side files", async () => {
    const rig = await makeRig("astra-setaside-purge-", dirs);
    const { emailItem, rows } = await folderWithSetAside(rig);
    const daemon = await boot(rig);
    const gone = [rows.email, rows.blank, rows.foreign, rows.stale];
    // Until it is purged, what each row leaves is there to be found, byte for byte.
    const before = traces(
      rig.dataDir,
      gone.flatMap((row) => rowNeedles(row)),
    );
    for (const needle of gone.flatMap((row) => rowNeedles(row))) {
      if (needle !== "") expect(before.some((hit) => hit.endsWith(`: ${needle}`))).toBe(true);
    }

    const purged = (await rpc(daemon, "connectors.purge", { kind: "email" })) as {
      itemIds: string[];
    };
    expect([...purged.itemIds].sort()).toEqual([emailItem, ...gone.map((row) => row.id)].sort());
    // Another connector's rows, which can be told, stay until it is purged.
    expect(keptIds(rig)).toEqual([OLD.chat, OLD.chatKinded].sort());
    expect(
      traces(
        rig.dataDir,
        gone.flatMap((row) => rowNeedles(row)),
      ),
    ).toEqual([]);

    await rpc(daemon, "connectors.purge", { kind: "chat" });
    expect(keptIds(rig)).toEqual([]);
    expect(
      traces(
        rig.dataDir,
        [rows.chat, rows.chatKinded].flatMap((row) => rowNeedles(row)),
      ),
    ).toEqual([]);
    await daemon.stop();
    expect(auditHerDb(join(rig.dataDir, "her.db")).problems).toEqual([]);
  }, 180_000);

  it("counts what is set aside and deletes all of it on its own, from her daemon and from the astra command with --yes", async () => {
    const rig = await makeRig("astra-setaside-all-", dirs);
    const { emailItem, rows } = await folderWithSetAside(rig);
    const daemon = await boot(rig);
    expect(await rpc(daemon, "connectors.setAside.status", {})).toEqual({ count: 6 });

    const purged = (await rpc(daemon, "connectors.setAside.purge", {})) as {
      kind: null;
      itemIds: string[];
      memoryIds: string[];
    };
    expect(purged.kind).toBeNull();
    expect([...purged.itemIds].sort()).toEqual(
      Object.values(rows)
        .map((row) => row.id)
        .sort(),
    );
    expect(purged.memoryIds).toEqual([]);
    expect(await rpc(daemon, "connectors.setAside.status", {})).toEqual({ count: 0 });
    // The email's digest is still the email item's, which stays.
    const needles = Object.values(rows).flatMap((row) => rowNeedles(row, row !== rows.email));
    expect(traces(rig.dataDir, needles)).toEqual([]);
    // Only what was set aside: the email she read is still hers.
    expect(daemon.getStore()?.all<{ id: string }>("SELECT id FROM connector_items")).toEqual([
      { id: emailItem },
    ]);
    await daemon.stop();
    expect(auditHerDb(join(rig.dataDir, "her.db")).problems).toEqual([]);

    // The same from the command line, which, as for a whole connector, wants --yes.
    const other = await makeRig("astra-setaside-cli-", dirs);
    const { rows: otherRows } = await folderWithSetAside(other);
    const counted = await cli(other, ["connectors", "set-aside"]);
    expect(counted).toMatchObject({ code: 0 });
    expect(counted.out).toContain("6 connector item(s)");
    const unconfirmed = await cli(other, ["connectors", "set-aside", "purge"]);
    expect(unconfirmed.code).not.toBe(0);
    expect(unconfirmed.out).toContain("--yes");
    expect(keptIds(other)).toHaveLength(6);
    const confirmed = await cli(other, ["connectors", "set-aside", "purge", "--yes"]);
    expect(confirmed).toMatchObject({ code: 0 });
    expect(confirmed.out).toContain("Deleted 6 set-aside connector item(s)");
    expect(keptIds(other)).toEqual([]);
    expect(
      traces(
        other.dataDir,
        Object.values(otherRows).flatMap((row) => rowNeedles(row, row !== otherRows.email)),
      ),
    ).toEqual([]);
    expect(await cli(other, ["connectors", "set-aside", "--json"])).toMatchObject({
      code: 0,
      out: `${JSON.stringify({ count: 0 }, null, 2)}\n`,
    });
    expect(auditHerDb(join(other.dataDir, "her.db")).problems).toEqual([]);
  }, 240_000);

  it("forgetting an item by an id it had before reaches it where it was set aside", async () => {
    const rig = await makeRig("astra-setaside-item-", dirs);
    const { rows } = await folderWithSetAside(rig);
    const daemon = await boot(rig);

    for (const name of ["chatKinded", "blank"] as const) {
      const forgot = (await rpc(daemon, "connectors.purgeItem", { id: OLD[name] })) as {
        itemIds: string[];
      };
      expect(forgot.itemIds).toEqual([rows[name].id]);
    }
    expect(keptIds(rig)).toEqual([OLD.email, OLD.chat, OLD.foreign, OLD.stale].sort());
    // Their digests are other rows' too: the chat row's, and none.
    expect(
      traces(
        rig.dataDir,
        [rows.chatKinded, rows.blank].flatMap((row) => rowNeedles(row, false)),
      ),
    ).toEqual([]);
    await daemon.stop();
  }, 180_000);
});

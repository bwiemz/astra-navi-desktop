import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore, KeyUnavailableError } from "../src/core/encryptedStore.ts";
import { recoverEncryptedStoreAccess } from "../src/core/keyRecovery.ts";
import { EmailConnector, keyedItemId } from "../src/core/memoryConnectors/index.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import {
  KEYED_DIGEST_PREFIX,
  keyedDigest,
  lookupKey,
  openMeta,
  sealMeta,
} from "../src/core/sealedColumns.ts";
import type { AstraDaemon } from "../src/daemon/runtime.ts";
import { auditHerDb, makeRig, newDaemon, PROBE, rpc, type Rig } from "./helpers/zpDataDir.ts";

/**
 * A connector item's id in her.db says nothing readable. The version before kept it as
 * `conn-<kind>-k<24 hex>`: anyone holding the file could count, per connector, the items she
 * had read (how many emails, how many chats). Now it is `conn-k<24 hex>`: which connector an
 * item came from goes into the keyed digest it is made from, and is kept in its sealed `meta`.
 * Items an older version stored are moved once, with their word index; a note saved after
 * reading one still goes when that item is forgotten.
 *
 * Moving an item means opening it. One that does not open (its `meta` or its words damaged,
 * or sealed for another row) may hold what the user wrote (their own emails, chats, calendar
 * entries), and its source may be gone, so it is not deleted: it is set aside whole, sealed,
 * in `connector_items_set_aside`, and goes when its connector is purged.
 */

const UNKINDED = /^conn-k[0-9a-f]{24}$/;
const BODY = "CanaryUnkindedConnectorBodyOcelot";
const USER_WROTE = "CanaryTheUserWroteThisEmailNarwhal";

const dirs: string[] = [];
const daemons: AstraDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop().catch(() => undefined);
  const { rm } = await import("node:fs/promises");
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

/** Every file under `dir` that holds `needle`. */
function filesHolding(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (at: string): void => {
    if (!existsSync(at)) return;
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && readFileSync(full).includes(Buffer.from(needle))) hits.push(full);
    }
  };
  walk(dir);
  return hits;
}

/** The id the version before gave an item: keyed, with its connector's kind in it. */
function kindedId(enc: EncryptedStore, kind: string, plainId: string): string {
  const digest = keyedDigest(enc, "connector-item-id", plainId);
  return `conn-${kind}-k${digest.slice(KEYED_DIGEST_PREFIX.length, KEYED_DIGEST_PREFIX.length + 24)}`;
}

const FIELDS = [
  ["source_uri", "source_uri"],
  ["title", "title"],
  ["text", "text"],
  ["tags_json", "tags"],
  ["metadata_json", "metadata"],
] as const;

/** Moves a stored item to another id, its sealed columns and words with it, as an older version kept it. */
function moveItem(db: DatabaseSync, enc: EncryptedStore, from: string, to: string): void {
  const row = db.prepare("SELECT * FROM connector_items WHERE id = ?").get(from) as Record<
    string,
    string
  >;
  const resealed = FIELDS.map(([column, field]) =>
    row[column] === ""
      ? ""
      : enc.sealField(
          enc.unsealField(row[column] ?? "", `conn:${from}:${field}`),
          `conn:${to}:${field}`,
        ),
  );
  const meta = sealMeta(enc, "connector_items", [to], {
    ...openMeta(enc, "connector_items", [from], row["meta"]),
  });
  db.prepare(
    "UPDATE connector_items SET id = ?, source_uri = ?, title = ?, text = ?, tags_json = ?, metadata_json = ?, meta = ? WHERE id = ?",
  ).run(to, ...resealed, meta, from);
  db.prepare("UPDATE connector_words SET id = ? WHERE id = ?").run(to, from);
}

/** An email the connector reads, in a folder of its own. Returns its path and the connector's own id for it. */
async function anEmail(rig: Rig): Promise<{ path: string; plainId: string }> {
  const srcDir = join(rig.root, "src");
  await mkdir(srcDir, { recursive: true });
  const path = join(srcDir, "plan.eml");
  await writeFile(
    path,
    `From: alice@local.test\r\nSubject: Plan\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n\r\nThe ${BODY} plan.`,
  );
  const [plainId] = (await new EmailConnector({ sources: [path] }).ingest()).records.map(
    (record) => record.id,
  );
  if (!plainId) throw new Error("the connector found no email");
  return { path, plainId };
}

async function ingestEmail(daemon: AstraDaemon, path: string): Promise<void> {
  await rpc(daemon, "connectors.enable", {
    kind: "email",
    scopePromptConfirmed: true,
    sources: [path],
  });
  await rpc(daemon, "connectors.ingest", { kind: "email" });
}

function itemIds(daemon: AstraDaemon): string[] {
  const store = daemon.getStore();
  if (!store) throw new Error("expected her.db");
  return store.all<{ id: string }>("SELECT id FROM connector_items ORDER BY id").map((r) => r.id);
}

interface SetAside {
  id: string;
  sourceKind: string;
  kept: { id: string; columns: Record<string, { plain?: string; sealed?: string }> };
}

/** What is set aside, opened with `enc`. */
function setAsideRows(dataDir: string, enc: EncryptedStore): SetAside[] {
  const db = new DatabaseSync(join(dataDir, "her.db"), { readOnly: true });
  try {
    const table = db
      .prepare("SELECT 1 AS hit FROM sqlite_master WHERE name = 'connector_items_set_aside'")
      .get();
    if (!table) return [];
    return (
      db
        .prepare("SELECT id, source_kind, row FROM connector_items_set_aside ORDER BY rowid")
        .all() as {
        id: string;
        source_kind: string;
        row: string;
      }[]
    ).map((row) => {
      expect(row.row).toMatch(/^enc:v1:/);
      return {
        id: row.id,
        sourceKind: row.source_kind,
        kept: JSON.parse(
          enc.unsealField(row.row, `connector_set_aside:${row.id}`),
        ) as SetAside["kept"],
      };
    });
  } finally {
    db.close();
  }
}

describe("connector item ids name no connector", () => {
  it("keeps a new item under an id without its kind, and moves the ids the version before gave once, notes saved from them included", async () => {
    const rig = await makeRig("astra-conn-unkinded-", dirs);
    const { path, plainId } = await anEmail(rig);

    const first = await boot(rig);
    await ingestEmail(first, path);
    const [newId] = itemIds(first);
    expect(newId).toMatch(UNKINDED);
    const enc = first.getStore()?.getEncryptedStore();
    if (!enc || !newId) throw new Error("expected encryption on and one item");
    expect(keyedItemId(enc, "email", plainId)).toBe(newId);
    const oldId = kindedId(enc, "email", plainId);
    // A note saved, in the version before, after reading the item: it names the item's old id.
    const memory = first.getMemoryStore();
    if (!memory) throw new Error("expected her notes");
    const noteId = (
      await memory.save({
        kind: "fact",
        text: "The plan is on",
        source: "explicit",
        provenanceClass: "imported",
        trust: "untrusted",
        tainted: true,
        classification: "local-only",
        tags: ["local-only"],
        connectorItemIds: [oldId],
      })
    ).memory.id;
    await first.stop();

    // The item as the version before kept it: under its old id, which says "email".
    const db = new DatabaseSync(join(rig.dataDir, "her.db"));
    try {
      moveItem(db, encOf(rig), newId, oldId);
      db.prepare("DELETE FROM brought_over WHERE what LIKE 'connector-ids:%'").run();
    } finally {
      db.close();
    }
    expect(filesHolding(rig.dataDir, "conn-email-")).not.toEqual([]);

    const again = await boot(rig);
    // Moved to the id a fresh read gives it; the kind is in no file, nor the old id.
    expect(itemIds(again)).toEqual([newId]);
    expect(filesHolding(rig.dataDir, "conn-email-")).toEqual([]);
    expect(filesHolding(rig.dataDir, oldId.slice(oldId.lastIndexOf("-k") + 2))).toEqual([]);
    const found = (await rpc(again, "connectors.search", { query: BODY })) as {
      results: { id: string; sourceKind: string; text: string }[];
    };
    expect(found.results.map((item) => [item.id, item.sourceKind])).toEqual([[newId, "email"]]);
    // Reading it again replaces it rather than adding a second copy.
    await rpc(again, "connectors.ingest", { kind: "email" });
    expect(itemIds(again)).toEqual([newId]);
    // Forgotten by the old id a list shown before the move gave: the note goes with it.
    const purged = (await rpc(again, "connectors.purgeItem", { id: oldId })) as {
      itemIds: string[];
      memoryIds: string[];
    };
    expect(purged).toMatchObject({ itemIds: [newId], memoryIds: [noteId] });
    expect(itemIds(again)).toEqual([]);
    await again.stop();
    expect(auditHerDb(join(rig.dataDir, "her.db")).problems).toEqual([]);
  }, 120_000);

  it("sets an item that does not open aside, sealed, instead of deleting it: through a key change, a restore and a recovery, until its connector is purged", async () => {
    const rig = await makeRig("astra-conn-setaside-", dirs);
    const { path } = await anEmail(rig);
    const first = await boot(rig);
    await ingestEmail(first, path);
    const [goodId] = itemIds(first);
    await first.stop();

    const enc = encOf(rig);
    // Ids as two older versions gave them: the connector's own (plain) and keyed with the kind.
    const plainDamaged = "conn-email-0123456789ab";
    const plainUnopenable = "conn-chat-89abcdef0123";
    const kindedDamaged = "conn-email-k0123456789abcdef01234567";
    const all = [plainDamaged, plainUnopenable, kindedDamaged];
    const db = new DatabaseSync(join(rig.dataDir, "her.db"));
    try {
      const insert = db.prepare(
        "INSERT INTO connector_items (id, source_kind, source_uri, title, text, tags_json, metadata_json, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      );
      // What the user wrote, readable to her, but its `meta` is another row's: it cannot be told
      // when it was read or how it may be used, so it is not moved.
      for (const id of [plainDamaged, kindedDamaged]) {
        insert.run(
          id,
          lookupKey(enc, "connector-kind", "email"),
          enc.sealField("mail://sent/1", `conn:${id}:source_uri`),
          enc.sealField("Re: plan", `conn:${id}:title`),
          enc.sealField(`I wrote: ${USER_WROTE}`, `conn:${id}:text`),
          enc.sealField("[]", `conn:${id}:tags`),
          enc.sealField("{}", `conn:${id}:metadata`),
          sealMeta(enc, "connector_items", ["another-row"], { sourceKind: "email" }),
        );
      }
      // Words sealed for another row: they do not open at all.
      insert.run(
        plainUnopenable,
        lookupKey(enc, "connector-kind", "chat"),
        enc.sealField("chat://1", "conn:other:source_uri"),
        "",
        enc.sealField("x", "conn:other:text"),
        enc.sealField("[]", "conn:other:tags"),
        enc.sealField("{}", "conn:other:metadata"),
        sealMeta(enc, "connector_items", [plainUnopenable], {
          sourceKind: "chat",
          timestamp: "2026-12-01T09:00:00.000Z",
          provenanceClass: "imported",
        }),
      );
      db.prepare("DELETE FROM brought_over WHERE what LIKE 'connector-ids:%'").run();
    } finally {
      db.close();
    }

    const again = await boot(rig);
    const idsAfter = itemIds(again);
    await again.stop();

    const expectSetAside = (dataDir: string, key: EncryptedStore, ids: string[]): void => {
      const rows = setAsideRows(dataDir, key);
      expect(rows.map((row) => row.kept.id).sort()).toEqual([...ids].sort());
      for (const row of rows) {
        expect(row.id).toMatch(/^sa-[0-9a-f]{16}$/);
        if (row.kept.id === plainUnopenable) {
          expect(row.kept.columns["text"]?.sealed).toMatch(/^enc:v1:/);
          continue;
        }
        // What opened is kept open inside the sealed row; what did not, as it was found.
        expect(row.kept.columns["text"]).toEqual({ plain: `I wrote: ${USER_WROTE}` });
        expect(row.kept.columns["meta"]?.sealed).toMatch(/^enc:v1:/);
      }
    };
    expectSetAside(rig.dataDir, enc, all);
    expect(idsAfter).toEqual([goodId]);
    // Sealed: neither what the user wrote nor the old ids are readable in any file.
    expect(filesHolding(rig.dataDir, USER_WROTE)).toEqual([]);
    for (const id of all) expect(filesHolding(rig.dataDir, id)).toEqual([]);
    expect(filesHolding(rig.dataDir, "conn-chat-")).toEqual([]);
    expect(auditHerDb(join(rig.dataDir, "her.db")).problems).toEqual([]);

    // A key change seals it again under the new key (and makes a new recovery key).
    const rotating = encOf(rig);
    await rotating.rotateKey(randomBytes(32));
    const recoveryKey = rotating.takePendingRecoveryKey();
    if (!recoveryKey) throw new Error("the key change made no recovery key");
    expectSetAside(rig.dataDir, encOf(rig), all);

    // A profile backup restored on another machine's key brings it, still openable.
    const archive = join(rig.root, "profile.anprof");
    await exportProfileBackup(rig.dataDir, archive, {
      passphrase: "conn-set-aside-backup-not-a-secret",
      encryptedStore: encOf(rig),
    });
    const other = await makeRig("astra-conn-setaside-b-", dirs);
    const otherEnc = encOf(other);
    otherEnc.verifyKeyAccess();
    await importProfileBackup(archive, other.dataDir, {
      passphrase: "conn-set-aside-backup-not-a-secret",
      targetEncryptedStore: otherEnc,
    });
    expectSetAside(other.dataDir, encOf(other), all);

    // With the keyring empty she starts locked, and her.db (set-aside rows and all) is not touched.
    rig.keyring.map.clear();
    const herDb = join(rig.dataDir, "her.db");
    const lockedBefore = readFileSync(herDb);
    const locked = newDaemon(rig);
    daemons.push(locked);
    await expect(locked.start()).rejects.toThrow(KeyUnavailableError);
    await locked.stop();
    expect(readFileSync(herDb).equals(lockedBefore)).toBe(true);

    // Her data recovered with the recovery key on that empty keyring: still there, still openable.
    await recoverEncryptedStoreAccess({
      dataDir: rig.dataDir,
      recoveryKey,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    expectSetAside(rig.dataDir, encOf(rig), all);

    // Purging a connector purges what was set aside from it too.
    const last = await boot(rig);
    const purgedEmail = (await rpc(last, "connectors.purge", { kind: "email" })) as {
      itemIds: string[];
    };
    expect(purgedEmail.itemIds).toContain(goodId);
    expectSetAside(rig.dataDir, encOf(rig), [plainUnopenable]);
    await rpc(last, "connectors.purge", { kind: "chat" });
    expectSetAside(rig.dataDir, encOf(rig), []);
    await last.stop();
    expect(auditHerDb(join(rig.dataDir, "her.db")).problems).toEqual([]);
  }, 180_000);
});

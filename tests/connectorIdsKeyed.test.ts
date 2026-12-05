import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EmailConnector, keyedItemId } from "../src/core/memoryConnectors/index.ts";
import { lookupKey, openMeta, sealMeta } from "../src/core/sealedColumns.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * Connector item ids are kept keyed, not as the plain hash a connector names an item by
 * (`conn-<kind>-<sha256 of what it is in its source>`). An install an older version filled is
 * moved over once, on a real daemon start, and a note saved from an item under its old id still
 * goes when that item is purged.
 */
const PASSPHRASE = "connector-ids-passphrase";
const BODY = "CanaryConnectorIdBodyPangolin";
const KEYED = /^conn-k[0-9a-f]{24}$/;

const tempDirs: string[] = [];
async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

type Rpc = (name: string, params?: Record<string, unknown>) => Promise<unknown>;

async function startDaemon(dataDir: string, workspace: string): Promise<[AstraDaemon, Rpc]> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: workspace,
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: PASSPHRASE,
  });
  await daemon.start();
  const rpc: Rpc = (name, params = {}) => {
    const handler = daemon.getRegisteredRpcHandler(name);
    if (!handler) throw new Error(`${name} is not registered`);
    return Promise.resolve(handler(params, { emitEvent: () => undefined }));
  };
  return [daemon, rpc];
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

const FIELDS = [
  ["source_uri", "source_uri"],
  ["title", "title"],
  ["text", "text"],
  ["tags_json", "tags"],
  ["metadata_json", "metadata"],
] as const;

describe("connector item ids", () => {
  it("keys new items, moves items an older version stored under their plain id, and purges notes saved from them", async () => {
    const root = await makeTempDir("astra-conn-ids-");
    const dataDir = join(root, "data");
    const workspace = join(root, "workspace");
    const srcDir = join(root, "src");
    await mkdir(srcDir, { recursive: true });
    const emlPath = join(srcDir, "plan.eml");
    await writeFile(
      emlPath,
      `From: alice@local.test\r\nSubject: Plan\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n\r\nThe ${BODY} plan.`,
    );
    const [plainId] = (await new EmailConnector({ sources: [emlPath] }).ingest()).records.map(
      (record) => record.id,
    );
    if (!plainId) throw new Error("the connector found no email");

    // An install as an older version left it: the item under its plain id, a note saved from it.
    const [first, firstRpc] = await startDaemon(dataDir, workspace);
    let noteId: string;
    let keyedId: string;
    try {
      await firstRpc("connectors.enable", {
        kind: "email",
        scopePromptConfirmed: true,
        sources: [emlPath],
      });
      await firstRpc("connectors.ingest", { kind: "email" });
      const store = first.getStore();
      if (!store) throw new Error("expected her.db");
      const ids = store.all<{ id: string }>("SELECT id FROM connector_items").map((r) => r.id);
      expect(ids).toHaveLength(1);
      keyedId = ids[0] ?? "";
      // A new item is kept under its keyed id, never the plain one.
      expect(keyedId).toMatch(KEYED);
      expect(keyedId).not.toBe(plainId);
      const enc = store.getEncryptedStore();
      if (!enc) throw new Error("expected encryption on");
      expect(keyedItemId(enc, "email", plainId)).toBe(keyedId);

      const memory = first.getMemoryStore();
      if (!memory) throw new Error("expected her notes");
      noteId = (
        await memory.save({
          kind: "fact",
          text: "The plan is on",
          source: "explicit",
          provenanceClass: "imported",
          trust: "untrusted",
          tainted: true,
          classification: "local-only",
          tags: ["local-only"],
          connectorItemIds: [plainId],
        })
      ).memory.id;
    } finally {
      await first.stop();
    }

    // Turn the stored item back into what an older version wrote: sealed under its plain id.
    const enc = new EncryptedStore({ dataDir, passphrase: PASSPHRASE });
    const db = new DatabaseSync(join(dataDir, "her.db"));
    try {
      const row = db.prepare("SELECT * FROM connector_items WHERE id = ?").get(keyedId) as Record<
        string,
        string
      >;
      const resealed = FIELDS.map(([column, field]) =>
        row[column] === ""
          ? ""
          : enc.sealField(
              enc.unsealField(row[column] ?? "", `conn:${keyedId}:${field}`),
              `conn:${plainId}:${field}`,
            ),
      );
      // Its `meta` (which connector, and when) is sealed for the row's id, so it moves too.
      const meta = sealMeta(enc, "connector_items", [plainId], {
        ...openMeta(enc, "connector_items", [keyedId], row["meta"]),
      });
      db.prepare(
        "UPDATE connector_items SET id = ?, source_uri = ?, title = ?, text = ?, tags_json = ?, metadata_json = ?, meta = ? WHERE id = ?",
      ).run(plainId, ...resealed, meta, keyedId);
      db.prepare("UPDATE connector_words SET id = ? WHERE id = ?").run(plainId, keyedId);
      // And one an older version wrote that no longer opens.
      db.prepare(
        "INSERT INTO connector_items (id, source_kind, source_uri, title, text, tags_json, metadata_json, meta) VALUES (?, ?, ?, '', ?, ?, ?, ?)",
      ).run(
        "conn-email-0123456789ab",
        lookupKey(enc, "connector-kind", "email"),
        enc.sealField("x", "conn:other:source_uri"),
        enc.sealField("x", "conn:other:text"),
        enc.sealField("[]", "conn:other:tags"),
        enc.sealField("{}", "conn:other:metadata"),
        sealMeta(enc, "connector_items", ["conn-email-0123456789ab"], {
          sourceKind: "email",
          timestamp: "2026-12-01T09:00:00.000Z",
          provenanceClass: "imported",
        }),
      );
      db.prepare("DELETE FROM brought_over WHERE what LIKE 'connector-ids:%'").run();
    } finally {
      db.close();
    }
    expect(filesHolding(dataDir, plainId)).not.toEqual([]);

    const [again, rpc] = await startDaemon(dataDir, workspace);
    try {
      const store = again.getStore();
      if (!store) throw new Error("expected her.db");
      // Moved to the same keyed id a fresh ingest gives; the one that does not open is set aside.
      expect(store.all<{ id: string }>("SELECT id FROM connector_items").map((r) => r.id)).toEqual([
        keyedId,
      ]);
      expect(store.wasBroughtOver("connector-ids:unkinded")).toBe(true);
      // The plain id is in no file: not in her.db, its free pages or its side file.
      const plainHash = plainId.slice(plainId.lastIndexOf("-") + 1);
      expect(filesHolding(dataDir, plainHash)).toEqual([]);
      expect(filesHolding(dataDir, "0123456789ab")).toEqual([]);

      const found = (await rpc("connectors.search", { query: BODY })) as {
        results: { id: string; text: string }[];
      };
      expect(found.results.map((item) => item.id)).toEqual([keyedId]);
      expect(found.results[0]?.text).toContain(BODY);
      // Ingesting it again replaces it rather than adding a second copy.
      await rpc("connectors.ingest", { kind: "email" });
      expect(store.all<{ id: string }>("SELECT id FROM connector_items").map((r) => r.id)).toEqual([
        keyedId,
      ]);

      // The note saved under the old id goes with the item.
      const purged = (await rpc("connectors.purgeItem", { id: keyedId })) as {
        itemIds: string[];
        memoryIds: string[];
      };
      expect(purged.itemIds).toEqual([keyedId]);
      expect(purged.memoryIds).toEqual([noteId]);
      expect(again.getMemoryStore()?.get(noteId)).toBeUndefined();
      expect(store.all("SELECT id FROM connector_items")).toEqual([]);
      expect(store.all("SELECT id FROM connector_words")).toEqual([]);
    } finally {
      await again.stop();
    }
  }, 60_000);
});

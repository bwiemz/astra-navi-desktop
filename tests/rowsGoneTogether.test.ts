import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { executeCryptographicErasure } from "../src/core/erasureCascade.ts";
import { MemoryStore, type Memory } from "../src/core/memory.ts";
import { ChatConnector, MemoryConnectorManager } from "../src/core/memoryConnectors/index.ts";
import { HerStore, packVector } from "../src/core/store.ts";

/**
 * What she has of a note, an episode or an imported item is in several tables of her.db, and the
 * word indexes have no key to it. What is erased is gone from every table, what is written again
 * is there once, and nothing else is touched.
 */

let dir: string;
let enc: EncryptedStore;
let db: HerStore;
let memory: MemoryStore;
let episodes: EpisodicGraph;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-rows-"));
  enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  enc.verifyKeyAccess();
  db = await HerStore.open(join(dir, "her.db"), { encryptedStore: enc });
  memory = new MemoryStore(join(dir, "memory.json"), db, { encryptedStore: enc });
  await memory.load();
  db.ensureM2Tables();
  episodes = new EpisodicGraph(db);
});
afterEach(async () => {
  db.close();
  await rm(dir, { recursive: true, force: true });
});

async function saveWithVector(id: string, text: string): Promise<void> {
  await memory.save({
    id,
    kind: "fact",
    text,
    subject: id,
    provenanceClass: "owner_direct",
    source: "explicit",
  } as Memory);
  db.run(
    "INSERT OR REPLACE INTO memory_vectors (id, kind, hash, vector) VALUES (?, 'passage', 'h', ?)",
    id,
    packVector(new Float32Array([1, 2, 3])),
  );
}

const idsIn = (table: string, column = "id"): (string | number)[] =>
  db
    .all<Record<string, string | number>>(`SELECT ${column} FROM ${table} ORDER BY ${column}`)
    .map((row) => row[column] ?? "");

const FACT_TABLES = ["memory_facts", "memory_words", "memory_vectors"];

function episode(summary: string): number {
  return episodes.recordEpisode({
    kind: "contextual_event",
    contextBucket: "code",
    activeApp: "editor",
    mode: "chat",
    summary,
  });
}

const indexedUnder = (word: string): number[] =>
  db
    .all<{ episode_id: number }>(
      "SELECT episode_id FROM episode_words WHERE episode_words MATCH ?",
      `"${enc.blindToken(word)}"`,
    )
    .map((row) => row.episode_id);

describe("a note", () => {
  it("that is forgotten takes its words, its vector and its edges along, and no other's", async () => {
    await saveWithVector("tea", "He drinks genmaicha");
    await saveWithVector("printer", "The printer is a Brother");
    for (const factId of ["tea", "printer"]) {
      await memory.addGraphEdge({
        sourceEntity: "sam",
        relation: "knows",
        targetEntity: factId,
        factId,
        provenanceClass: "owner_direct",
      });
    }
    for (const table of FACT_TABLES) expect(idsIn(table), table).toEqual(["printer", "tea"]);
    await memory.forget("tea");
    for (const table of FACT_TABLES) expect(idsIn(table), table).toEqual(["printer"]);
    expect(idsIn("memory_edges", "fact_id")).toHaveLength(1);
    expect(memory.getEdges().map((edge) => edge.targetEntity)).toEqual(["printer"]);
  });

  it("is erased from her.db by an id of its own, an edge by its own id", async () => {
    await saveWithVector("tea", "He drinks genmaicha");
    await saveWithVector("printer", "The printer is a Brother");
    for (const targetEntity of ["genmaicha", "oolong"]) {
      await memory.addGraphEdge({
        sourceEntity: "sam",
        relation: "drinks",
        targetEntity,
        provenanceClass: "owner_direct",
      });
    }
    const edge = memory.getEdges().find((each) => each.targetEntity === "genmaicha");
    if (!edge) throw new Error("no edge");
    // Her.db alone, as where the note file is not at hand: nothing else takes the rows out.
    const { receipt } = await executeCryptographicErasure({
      targetIds: ["tea", edge.id],
      reason: "test",
      surfaces: { herStore: db, dataDir: dir },
    });
    expect(receipt.surfaces.sqliteAndVectors.purgedVectorRows).toBe(1);
    for (const table of FACT_TABLES) expect(idsIn(table), table).toEqual(["printer"]);
    expect(idsIn("memory_edges")).toHaveLength(1);
    expect(idsIn("memory_edges")).not.toContain(edge.id);
  });
});

describe("an episode", () => {
  it("that is erased by a word takes its words along, and no other's", async () => {
    const first = episode("He planned the harbor trip");
    const second = episode("He fixed the printer");
    await executeCryptographicErasure({
      targetIds: [],
      matchTokens: ["harbor"],
      reason: "test",
      surfaces: { herStore: db, dataDir: dir },
    });
    expect(idsIn("episodes")).toEqual([second]);
    expect(idsIn("episode_words", "episode_id")).toEqual([second]);
    expect(first).not.toBe(second);
  });

  it("is in the index once, with the words it has now, also under the id of a deleted one", () => {
    const first = episode("He planned the harbor trip");
    episodes.updateEpisode(first, { summary: "He planned the winter trip", ownerConfirmed: true });
    expect(idsIn("episode_words", "episode_id")).toEqual([first]);
    expect(indexedUnder("winter")).toEqual([first]);
    expect(indexedUnder("harbor")).toEqual([]);

    episodes.deleteEpisode(first);
    expect(idsIn("episode_words", "episode_id")).toEqual([]);
    const next = episode("He fixed the printer");
    // The newest episode's id is given again: the words of the deleted one must not be under it.
    expect(next).toBe(first);
    expect(idsIn("episode_words", "episode_id")).toEqual([next]);
    expect(indexedUnder("winter")).toEqual([]);
    expect(indexedUnder("printer")).toEqual([next]);
  });
});

describe("an imported item", () => {
  async function takeIn(text: string): Promise<MemoryConnectorManager> {
    const file = join(dir, "chat.json");
    await writeFile(
      file,
      JSON.stringify([
        { id: "m1", sender: "Ana", text, timestamp: "2026-11-01T10:00:00.000Z" },
        {
          id: "m2",
          sender: "Ana",
          text: "unrelated copper",
          timestamp: "2026-11-01T11:00:00.000Z",
        },
      ]),
    );
    const manager = new MemoryConnectorManager({
      dataDir: dir,
      memoryStore: memory,
      store: db,
      encryptedStore: enc,
      connectors: [new ChatConnector({ sources: [file] })],
    });
    const run = await manager.ingestAll();
    expect(run.errors).toEqual([]);
    return manager;
  }

  it("is in the index once, with the words it has now", async () => {
    await takeIn("the harbor plan");
    const before = idsIn("connector_words");
    expect(before).toEqual(idsIn("connector_items"));
    expect(before.length).toBeGreaterThan(0);
    await takeIn("the winter plan");
    expect(idsIn("connector_words")).toEqual(idsIn("connector_items"));
    const words = db.all<{ words: string }>("SELECT words FROM connector_words");
    expect(words.some((row) => row.words.includes(enc.blindToken("winter")))).toBe(true);
    expect(words.some((row) => row.words.includes(enc.blindToken("harbor")))).toBe(false);
  });

  it("stays out altogether when its words cannot be written, and comes in the next time", async () => {
    const run = db.run.bind(db);
    const failing = vi.spyOn(db, "run").mockImplementation((sql, ...values) => {
      if (sql.startsWith("INSERT INTO connector_words")) throw new Error("disk full");
      return run(sql, ...values);
    });
    await expect(takeIn("the harbor plan")).rejects.toThrow("disk full");
    failing.mockRestore();
    expect(idsIn("connector_items")).toEqual([]);
    await takeIn("the harbor plan");
    expect(idsIn("connector_words")).toEqual(idsIn("connector_items"));
    expect(idsIn("connector_items").length).toBeGreaterThan(0);
  });
});

describe("a change of her key", () => {
  it("leaves one row an episode and one an imported item in the word indexes, under the new key", async () => {
    const ids = [episode("He planned the harbor trip"), episode("He fixed the printer")];
    const file = join(dir, "chat.json");
    await writeFile(
      file,
      JSON.stringify([
        { id: "m1", sender: "Ana", text: "the winter plan", timestamp: "2026-11-01T10:00:00.000Z" },
      ]),
    );
    const manager = new MemoryConnectorManager({
      dataDir: dir,
      memoryStore: memory,
      store: db,
      encryptedStore: enc,
      connectors: [new ChatConnector({ sources: [file] })],
    });
    await manager.ingestAll();
    const items = idsIn("connector_items");
    expect(items).toHaveLength(1);
    await enc.rotateKey(randomBytes(32), { store: db });
    expect(idsIn("episode_words", "episode_id")).toEqual(ids);
    expect(idsIn("connector_words")).toEqual(items);
    expect(indexedUnder("harbor")).toEqual([ids[0]]);
    const [words] = db.all<{ words: string }>("SELECT words FROM connector_words");
    expect(words?.words).toContain(enc.blindToken("winter"));
  });
});

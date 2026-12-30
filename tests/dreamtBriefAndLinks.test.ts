import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { EncryptedHippoRagSqliteIndex } from "../src/core/hippoRagPpr.ts";
import { MemoryDreamer } from "../src/core/memoryDreamer.ts";
import { MEMORY_OS_SEALED_FILE, MemoryOsStore } from "../src/core/memoryOs.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { HerStore } from "../src/core/store.ts";

/** What a dream leaves of her notes: the brief that quotes them, and the links between them. */

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Rig {
  readonly enc: EncryptedStore;
  readonly db: HerStore;
  readonly memory: MemoryStore;
  readonly memoryOs: MemoryOsStore;
  /** The numbers of each note. Any two are alike enough for a link. */
  readonly vectors: Map<string, Float32Array>;
}

async function newRig(): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "dreamt-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
  const db = new HerStore(join(dir, "her.db"), { encryptedStore: enc });
  cleanups.push(() => db.close());
  const memory = new MemoryStore(join(dir, "memory.json"), db, { encryptedStore: enc });
  await memory.load();
  const memoryOs = new MemoryOsStore({ encryptedStore: enc });
  memory.onAfterPersist(async () => {
    await memoryOs.syncFromMemoryStore(memory);
  });
  const rig: Rig = { enc, db, memory, memoryOs, vectors: new Map() };
  for (const text of ["He is allergic to peanuts", "His sister is called Clara", "He sails"]) {
    await learn(rig, text);
  }
  return rig;
}

async function learn(rig: Rig, text: string): Promise<string> {
  const { id } = (await rig.memory.save({ kind: "fact", text })).memory;
  const vector = new Float32Array(33);
  vector[0] = 1;
  vector[1 + rig.vectors.size] = 0.404;
  const length = Math.hypot(...vector);
  rig.vectors.set(
    id,
    vector.map((x) => x / length),
  );
  return id;
}

async function dream({ db, memory, memoryOs, vectors }: Rig): Promise<void> {
  const report = await new MemoryDreamer({ memory, db, memoryOs, vectors }).dream({
    userAway: true,
    gameActive: false,
    gpuTempC: 50,
    idleMinutes: 30,
  });
  expect(report).toMatchObject({ ran: true, tier1BriefPrecomputed: true, mergedGroups: [] });
}

const layered = async ({ enc }: Rig): Promise<string> =>
  (await enc.readEncrypted(MEMORY_OS_SEALED_FILE)).toString("utf8");

const idOf = ({ memory }: Rig, text: string): string => {
  const note = memory.all().find((one) => one.text.includes(text));
  if (!note) throw new Error(`There is no note about ${text}.`);
  return note.id;
};

describe("the brief a dream writes of her notes", () => {
  it("goes with the first of them he has her forget", async () => {
    const rig = await newRig();
    await dream(rig);
    expect(rig.memoryOs.getPrecomputedCoreBrief()).toContain("He is allergic to peanuts");
    // Another note is not in it, and leaves it as it is.
    const other = await learn(rig, "He plays the cello");
    await rig.memory.forget(other);
    expect(rig.memoryOs.getPrecomputedCoreBrief()).toContain("He is allergic to peanuts");

    await rig.memory.forget(idOf(rig, "peanuts"));
    expect(await layered(rig)).not.toContain("peanuts");
    expect(rig.memoryOs.getPrecomputedCoreBrief()).toBeNull();
    await dream(rig);
    expect(rig.memoryOs.getPrecomputedCoreBrief()).toContain("Clara");
    expect(await layered(rig)).not.toContain("peanuts");
  });

  it("goes when he corrects one of them, also when it says less now", async () => {
    const rig = await newRig();
    await dream(rig);
    await rig.memory.update(idOf(rig, "peanuts"), "He is allergic");
    expect(await layered(rig)).not.toContain("peanuts");
  });

  it("goes when an older version did not say what it is made of", async () => {
    const rig = await newRig();
    await rig.memoryOs.upsertPrecomputedCoreBrief(
      "- (fact) He is allergic to walnuts [OWNER:told]",
    );
    expect(await layered(rig)).toContain("walnuts");
    await rig.memoryOs.syncFromMemoryStore(rig.memory);
    expect(await layered(rig)).not.toContain("walnuts");
  });
});

describe("the links a dream finds between her notes", () => {
  const rowsOf = ({ db }: Rig): string[] =>
    ["entity_edges", "synonymy_edges"].flatMap((table) =>
      db.all<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`).map((row) => row.id),
    );
  const linked = ({ db, enc }: Rig): string[] => {
    const index = new EncryptedHippoRagSqliteIndex(db, enc);
    const pairs = [
      ...index.listEntityEdges().map((edge) => [edge.sourceEntity, edge.targetEntity]),
      ...index.listSynonymyEdges().map((edge) => [edge.nodeA, edge.nodeB]),
    ];
    return pairs.map((pair) => pair.sort().join(" ")).sort();
  };

  it("are there once, however often she dreams", async () => {
    const rig = await newRig();
    await dream(rig);
    const first = rowsOf(rig);
    // Three notes, each like the two others, in both tables.
    expect(first).toHaveLength(6);
    await dream(rig);
    await dream(rig);
    expect(rowsOf(rig)).toEqual(first);
  });

  it("go with a forgotten note, as do those an older version wrote again and again", async () => {
    const rig = await newRig();
    await dream(rig);
    const [peanuts, clara, sails] = ["peanuts", "Clara", "sails"].map((text) => idOf(rig, text));
    if (!peanuts || !clara || !sails) throw new Error("A note is missing.");
    const older = new EncryptedHippoRagSqliteIndex(rig.db, rig.enc);
    for (let night = 0; night < 3; night += 1) {
      older.upsertEntityEdgesBatch([
        {
          ...{ sourceEntity: clara, relation: "amem_neighbor", targetEntity: sails },
          ...{ factId: clara, provenanceClass: "owner_direct", weight: 0.8 },
          ...{ validFrom: "2026-01-02T03:04:05.000Z", validUntil: null },
        },
      ]);
      older.upsertSynonymyEdgesBatch([{ nodeA: clara, nodeB: sails, cosine: 0.86 }]);
    }
    expect(rowsOf(rig)).toHaveLength(12);

    await rig.memory.forget(peanuts);
    rig.vectors.delete(peanuts);
    await dream(rig);
    const both = [clara, sails].sort().join(" ");
    expect(linked(rig)).toEqual([both, both]);
  });

  it("stay while the notes have no vectors", async () => {
    const rig = await newRig();
    await dream(rig);
    const first = rowsOf(rig);
    rig.vectors.clear();
    await dream(rig);
    expect(rowsOf(rig)).toEqual(first);
  });
});

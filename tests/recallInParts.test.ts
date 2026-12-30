import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { embedBatches, LocalEmbedder, type Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";

/**
 * Many notes without vectors (the recall model allowed late, or many notes imported) all went to
 * the model as one batch. That took more memory than Electron gives out, and ended the app.
 */

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("what the recall model is given at once", () => {
  it("is few texts, and fewer the longer they are", () => {
    const lengths = Array.from({ length: 5_000 }, (_, i) => (i === 7 ? 1_200 : 20 + (i % 90)));
    const batches = embedBatches(lengths);
    expect(batches.flat().sort((a, b) => a - b)).toEqual(lengths.map((_, i) => i));
    expect(Math.max(...batches.map((batch) => batch.length))).toBe(64);
    // One long note made all 5,000 as long as itself.
    const withLong = batches.find((batch) => batch.includes(7)) ?? [];
    expect(withLong.length).toBeLessThanOrEqual(16);

    const long = embedBatches(Array.from({ length: 100 }, () => 1_200));
    expect(long.map((batch) => batch.length)).toEqual([16, 16, 16, 16, 16, 16, 4]);
    // Longer than any may be: still each in one.
    expect(embedBatches([9_000, 9_000, 3])).toEqual([[2], [0], [1]]);
    expect(embedBatches([])).toEqual([]);
  });

  it("comes back in the order it was asked in", async () => {
    const given: string[][] = [];
    const embedder = new LocalEmbedder(tmpdir(), {
      idleEvictMs: 0,
      loader: () =>
        Promise.resolve((texts: string[]) => {
          given.push(texts);
          const data = Float32Array.from(texts.flatMap((text) => [text.length, 1]));
          return Promise.resolve({ dims: [texts.length, 2], data });
        }),
    });
    cleanups.push(() => embedder.dispose());
    const texts = Array.from({ length: 300 }, (_, i) => "x".repeat(1 + ((i * 37) % 400)));
    const vectors = await embedder.embed(texts, "passage");
    expect(vectors.map((vector) => vector[0])).toEqual(
      texts.map((text) => `passage: ${text}`.length),
    );
    expect(given.length).toBeGreaterThan(4);
    expect(Math.max(...given.map((batch) => batch.length))).toBeLessThanOrEqual(64);
  });
});

describe("many notes without vectors", () => {
  const notes = 600;
  interface Rig {
    readonly memory: MemoryStore;
    readonly db: HerStore;
    readonly recall: Recall;
    readonly asked: string[][];
    /** What happens to a part before it is worked out. */
    before: (part: number) => Promise<void> | void;
  }

  async function newRig(): Promise<Rig> {
    const dir = await mkdtemp(join(tmpdir(), "parts-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const encryptedStore = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const db = new HerStore(join(dir, "her.db"), { encryptedStore });
    cleanups.push(() => db.close());
    const open = async (): Promise<MemoryStore> => {
      const store = new MemoryStore(join(dir, "memory.json"), db, { encryptedStore });
      await store.load();
      return store;
    };
    const { memory: note } = await (await open()).save({ kind: "fact", text: "A fact of his" });
    const text = (await encryptedStore.readEncrypted("memory.enc")).toString("utf8");
    const memories = Array.from({ length: notes }, (_, i) => ({
      ...note,
      id: i.toString(16).padStart(8, "0"),
      text: `Fact ${i} of his`,
    }));
    const file = { ...(JSON.parse(text) as object), memories };
    await encryptedStore.writeEncrypted("memory.enc", JSON.stringify(file));
    const memory = await open();
    expect(memory.all()).toHaveLength(notes);
    const asked: string[][] = [];
    const embedder: Embedder = {
      embed: async (texts) => {
        asked.push([...texts]);
        await rig.before(asked.length);
        return texts.map((_, i) => Float32Array.from([1, i]));
      },
    };
    const rig: Rig = {
      memory,
      db,
      asked,
      recall: new Recall(memory, embedder, db),
      before: () => {},
    };
    return rig;
  }

  const kept = (rig: Rig): number =>
    rig.db.one<{ c: number }>("SELECT count(*) AS c FROM memory_vectors")?.c ?? 0;

  it("get them part by part, and what is done stays when the rest fails", async () => {
    const rig = await newRig();
    rig.before = (part) => {
      if (part === 3) throw new Error("she is closing");
    };
    await expect(rig.recall.warm()).rejects.toThrow("she is closing");
    expect(rig.asked.map((part) => part.length)).toEqual([256, 256, 88]);
    expect(kept(rig)).toBe(512);

    rig.before = () => {};
    await rig.recall.warm();
    expect(rig.asked.at(-1)).toHaveLength(88);
    expect(kept(rig)).toBe(notes);
  });

  it("get them once when two ask for them at the same time", async () => {
    const rig = await newRig();
    await Promise.all([rig.recall.warm(), rig.recall.warm()]);
    expect(rig.asked.flat()).toHaveLength(notes);
    expect(new Set(rig.asked.flat()).size).toBe(notes);
    expect(kept(rig)).toBe(notes);
  });

  it("keep nothing of one he has her forget meanwhile", async () => {
    const rig = await newRig();
    const [goes] = rig.memory.all();
    if (!goes) throw new Error("There is no note.");
    rig.before = async (part) => {
      if (part === 1) await rig.memory.forget(goes.id);
    };
    await rig.recall.warm();
    expect(rig.asked.flat()).toHaveLength(notes);
    expect(kept(rig)).toBe(notes - 1);
    expect(rig.db.one("SELECT id FROM memory_vectors WHERE id = ?", goes.id)).toBeUndefined();
  });
});

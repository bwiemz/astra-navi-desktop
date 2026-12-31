import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { embedBatches, LocalEmbedder, type EmbedPace, type Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ANSWER_FROM_NOTES, describeRecalledForTurn, Recall } from "../src/core/recall.ts";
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

  it("is less at rest, with time for everything else after it, until somebody waits for it", async () => {
    const given: { many: number; at: number }[] = [];
    let isWaitedFor = false;
    const embedder = new LocalEmbedder(tmpdir(), {
      idleEvictMs: 0,
      loader: () =>
        Promise.resolve(async (texts: string[]) => {
          given.push({ many: texts.length, at: performance.now() });
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (given.length === 3) isWaitedFor = true;
          return { dims: [texts.length, 1], data: new Float32Array(texts.length) };
        }),
    });
    cleanups.push(() => embedder.dispose());
    const texts = Array.from({ length: 160 }, (_, i) => `note ${i}`);
    const vectors = await embedder.embed(texts, "passage", { gently: () => !isWaitedFor });
    expect(vectors).toHaveLength(160);
    expect(given.map(({ many }) => many)).toEqual(Array.from({ length: 10 }, () => 16));
    const between = given.slice(1).map(({ at }, i) => at - (given[i]?.at ?? 0));
    // 20 ms of work and 40 ms of rest, twice, and then no more rest.
    expect(Math.min(...between.slice(0, 2))).toBeGreaterThan(45);
    expect(Math.min(...between.slice(2))).toBeLessThan(45);

    given.length = 0;
    await embedder.embed(texts, "passage", { gently: () => false });
    expect(given.map(({ many }) => many)).toEqual([64, 64, 32]);
  });

  it("is nothing more once she closes, and that is not waited for", async () => {
    const closing = new AbortController();
    let batches = 0;
    const embedder = new LocalEmbedder(tmpdir(), {
      idleEvictMs: 0,
      loader: () =>
        Promise.resolve((texts: string[]) => {
          batches += 1;
          if (batches === 2) setTimeout(() => closing.abort(), 0);
          return Promise.resolve({ dims: [texts.length, 1], data: new Float32Array(texts.length) });
        }),
    });
    cleanups.push(() => embedder.dispose());
    const texts = Array.from({ length: 1_600 }, (_, i) => `note ${i}`);
    const pace = { gently: () => true, signal: closing.signal };
    await expect(embedder.embed(texts, "passage", pace)).rejects.toThrow(/abort/i);
    expect(batches).toBeLessThan(10);
    await expect(embedder.embed(texts, "passage", pace)).rejects.toThrow(/abort/i);
  });
});

describe("many notes without vectors", () => {
  interface Rig {
    readonly memory: MemoryStore;
    readonly db: HerStore;
    readonly recall: Recall;
    readonly asked: string[][];
    readonly paces: (EmbedPace | undefined)[];
    /** What happens to a part before it is worked out. */
    before: (part: number) => Promise<void> | void;
  }

  const notes = 600;
  async function newRig(notes = 600): Promise<Rig> {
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
    const paces: Rig["paces"] = [];
    const embedder: Embedder = {
      embed: async (texts, _kind, pace) => {
        asked.push([...texts]);
        paces.push(pace);
        await rig.before(asked.length);
        return texts.map((_, i) => Float32Array.from([1, i]));
      },
    };
    const rig: Rig = {
      memory,
      db,
      asked,
      paces,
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

  it("get them at rest, but at once while a question waits for them", async () => {
    const rig = await newRig();
    const gently: boolean[] = [];
    rig.before = async () => {
      gently.push(rig.paces.at(-1)?.gently() ?? false);
      if (gently.length === 1) void rig.recall.relevant("What fact of his?", { patienceMs: 60_000 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      gently.push(rig.paces.at(-1)?.gently() ?? false);
    };
    await rig.recall.warm();
    // Told before the question came, and after.
    expect(gently.slice(0, 4)).toEqual([true, false, false, false]);
  });

  it("do not keep a question waiting when they are very many", async () => {
    const rig = await newRig(1_400);
    let isHeld = true;
    rig.before = async (part) => {
      // The first part is done, and the second goes on for longer than anybody waits.
      while (isHeld && part > 1 && (rig.asked[part - 1]?.length ?? 0) > 1) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    const warm = rig.recall.warm();
    await vi.waitFor(() => expect(kept(rig)).toBe(256));
    const began = performance.now();
    const found = await rig.recall.relevant("Which fact of his was it, Fact 3?", { patienceMs: 20_000 });
    expect(performance.now() - began).toBeLessThan(10_000);
    // Only of those that have their numbers by now: a wrong note is worse than none.
    for (const { memory } of found) expect(rig.asked[0]?.some((text) => text.includes(memory.text))).toBe(true);
    isHeld = false;
    await warm;
    expect(kept(rig)).toBe(1_400);
  });

  it("have their words written once, and not again with every question", async () => {
    const rig = await newRig();
    rig.before = (part) => (part === 1 ? new Promise<void>(() => {}) : undefined);
    const wrote = vi.spyOn(rig.db, "run");
    const words = (): number => wrote.mock.calls.filter(([sql]) => sql.includes("INTO memory_words")).length;
    await rig.recall.relevant("Which fact of his?", { patienceMs: 5 });
    expect(words()).toBe(notes);
    await rig.recall.relevant("Which fact of his?", { patienceMs: 5 });
    expect(words()).toBe(notes);
    const [first] = rig.memory.all();
    if (!first) throw new Error("There is no note.");
    await rig.memory.update(first.id, "Another fact of his");
    wrote.mockClear();
    await rig.recall.relevant("Which fact of his?", { patienceMs: 5 });
    expect(wrote.mock.calls.filter(([sql, id]) => sql.includes("INTO memory_words") && id !== first.id)).toEqual([]);
    expect(rig.db.one<{ c: number }>("SELECT count(*) AS c FROM memory_words")?.c).toBe(notes);
  });

  it("wait for the next start when she closes", async () => {
    const rig = await newRig();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    rig.before = (part) => {
      if (part === 1) rig.recall.stop();
    };
    await expect(rig.recall.warm()).rejects.toThrow(/abort/i);
    expect(rig.asked).toHaveLength(1);
    expect(kept(rig)).toBe(256);
    expect(await rig.recall.relevant("Which fact of his?", { patienceMs: 1_000 })).toEqual([]);
    expect(warned).not.toHaveBeenCalled();
  });

  it("do not hold up what he asks her to remember", async () => {
    const rig = await newRig();
    await rig.memory.save({ kind: "fact", text: "Clara lives in Hamburg" });
    rig.before = () => new Promise<void>(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    cleanups.push(() => vi.useRealTimers());
    const closest = rig.recall.closestTopK("Clara moved from Hamburg to Bremen", ["fact"], 1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await closest).map(({ memory }) => memory.text)).toEqual(["Clara lives in Hamburg"]);
  });
});

describe("the notes beside a plain question", () => {
  it("are not said to answer it, which nobody has looked at", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hint-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const store = new MemoryStore(join(dir, "memory.json"));
    await store.load();
    const { memory } = await store.save({ kind: "fact", text: "River, lamp, copper and window" });
    const told = describeRecalledForTurn([{ memory, score: 1 }], "And which river runs through it?");
    expect(told).toContain("River, lamp");
    expect(told.endsWith(ANSWER_FROM_NOTES)).toBe(true);
    expect(ANSWER_FROM_NOTES).toMatch(/^\(If a saved note above answers this/);
  });
});

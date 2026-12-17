import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore, type Config } from "../src/core/config.ts";
import type { VocabularyEntry } from "../src/core/vocabulary.ts";
import { addVocabularyEntry, forgetVocabularyEntry } from "../src/core/vocabularyBook.ts";

const NAMES = { herName: "Astra", otherNames: [] as string[] };
const SAID = "The words she knows are changed only from Settings.";
const FORGED: VocabularyEntry = {
  id: "forged",
  term: "Forged",
  heardAs: ["forged heard"],
  addedBy: "settings",
  addedAt: "2000-01-01T00:00:00.000Z",
};

describe("the words she knows: who can change them", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function makeStore(): Promise<ConfigStore> {
    const dir = await mkdtemp(join(tmpdir(), "astra-vocab-book-"));
    dirs.push(dir);
    const store = new ConfigStore(join(dir, "config.json"));
    await store.load();
    return store;
  }

  describe("addVocabularyEntry and forgetVocabularyEntry", () => {
    // The voice command dispatcher's phrases: the Listen window would drop his real one.
    it("refuses a form or say-as the voice command dispatcher answers, and keeps a plain one", async () => {
      const store = await makeStore();
      await expect(
        addVocabularyEntry(store, { term: "Slepe", heardAs: ["go to sleep"] }, NAMES),
      ).rejects.toThrow("That's one of her stop words; it always keeps its meaning.");
      await expect(
        addVocabularyEntry(
          store,
          { term: "Fgt", heardAs: ["eff gee tee"], sayAs: "forget that" },
          NAMES,
        ),
      ).rejects.toThrow("That's one of her voice commands; it always keeps its meaning.");
      await expect(
        addVocabularyEntry(store, { term: "Stepp", heardAs: ["next step"] }, NAMES),
      ).rejects.toThrow("That's one of her voice commands; it always keeps its meaning.");
      expect(store.value.voice.vocabulary).toEqual([]);
      // A word the dispatcher does not answer on its own.
      const kept = await addVocabularyEntry(store, { term: "Nxt", heardAs: ["next"] }, NAMES);
      expect(store.value.voice.vocabulary).toEqual([kept]);
    });

    it("stamps id, addedBy and the given time, and ignores those fields on the candidate", async () => {
      const store = await makeStore();
      const candidate = {
        term: "  NSL ",
        heardAs: [" en es el "],
        sayAs: "N S L",
        id: "mine",
        addedBy: "brain",
        addedAt: "1999",
      };
      const entry = await addVocabularyEntry(
        store,
        candidate,
        NAMES,
        () => new Date("2026-12-15T10:00:00.000Z"),
      );
      expect(entry.id).not.toBe("mine");
      expect(entry.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(entry).toMatchObject({
        term: "NSL",
        heardAs: ["en es el"],
        sayAs: "N S L",
        addedBy: "settings",
        addedAt: "2026-12-15T10:00:00.000Z",
      });
      expect(store.value.voice.vocabulary).toEqual([entry]);
    });

    it("leaves out a say-as that is only blanks", async () => {
      const store = await makeStore();
      const entry = await addVocabularyEntry(
        store,
        { term: "NSL", heardAs: ["en es el"], sayAs: "   " },
        NAMES,
      );
      expect("sayAs" in entry).toBe(false);
    });

    it("throws the reason for a refused candidate and writes nothing", async () => {
      const store = await makeStore();
      await expect(
        addVocabularyEntry(store, { term: "Stopper", heardAs: ["stop"] }, NAMES),
      ).rejects.toThrow(/stop words/);
      expect(store.value.voice.vocabulary).toEqual([]);
    });

    it("takes her name from the names it is given", async () => {
      const store = await makeStore();
      await expect(
        addVocabularyEntry(store, { term: "Foo", heardAs: ["hey astra"] }, NAMES),
      ).rejects.toThrow("That holds her name. Leave her name out.");
      expect(store.value.voice.vocabulary).toEqual([]);
    });

    it("forgets by id, and says false for an unknown id", async () => {
      const store = await makeStore();
      const entry = await addVocabularyEntry(store, { term: "NSL", heardAs: ["en es el"] }, NAMES);
      expect(await forgetVocabularyEntry(store, "nope")).toBe(false);
      expect(store.value.voice.vocabulary).toHaveLength(1);
      expect(await forgetVocabularyEntry(store, entry.id)).toBe(true);
      expect(store.value.voice.vocabulary).toEqual([]);
    });
  });

  describe("ConfigStore", () => {
    it("refuses a path at or under voice.vocabulary with the exact words", async () => {
      const store = await makeStore();
      const entry = await addVocabularyEntry(store, { term: "NSL", heardAs: ["en es el"] }, NAMES);
      for (const path of ["voice.vocabulary", "voice.vocabulary.0", "voice.vocabulary.0.term"]) {
        await expect(store.setAtPath(path, path.endsWith("term") ? "x" : [])).rejects.toThrow(
          new Error(SAID),
        );
      }
      expect(store.value.voice.vocabulary).toEqual([entry]);
    });

    it("keeps the stored list when setAtPath writes the whole voice", async () => {
      const store = await makeStore();
      const entry = await addVocabularyEntry(store, { term: "NSL", heardAs: ["en es el"] }, NAMES);
      await store.setAtPath("voice", { ...store.value.voice, vocabulary: [FORGED] });
      expect(store.value.voice.vocabulary).toEqual([entry]);
    });

    it("keeps the stored list when update writes voice, and still sets the rest", async () => {
      const store = await makeStore();
      const entry = await addVocabularyEntry(store, { term: "NSL", heardAs: ["en es el"] }, NAMES);
      // The patch settings:save builds: the whole voice with only the speed changed.
      await store.update({ voice: { ...store.value.voice, speed: 1.2, vocabulary: [] } });
      expect(store.value.voice.speed).toBe(1.2);
      expect(store.value.voice.vocabulary).toEqual([entry]);
    });

    it("keeps a word added after the settings page took its copy of the voice", async () => {
      const store = await makeStore();
      const stale = { ...store.value.voice };
      const entry = await addVocabularyEntry(store, { term: "NSL", heardAs: ["en es el"] }, NAMES);
      await store.update({ voice: { ...stale, speed: 0.9 } });
      expect(store.value.voice.speed).toBe(0.9);
      expect(store.value.voice.vocabulary).toEqual([entry]);
    });

    it("sends the daemon the stored list, not the given one, when remote-backed", async () => {
      const store = await makeStore();
      const entry = await addVocabularyEntry(store, { term: "NSL", heardAs: ["en es el"] }, NAMES);
      const sent: Partial<Config>[] = [];
      store.setRemoteBacking({
        update: (patch) => {
          sent.push(patch);
          return Promise.resolve();
        },
      });
      await store.update({ voice: { ...store.value.voice, vocabulary: [FORGED] } });
      expect(sent).toHaveLength(1);
      expect(sent[0]?.voice?.vocabulary).toEqual([entry]);
      expect(store.value.voice.vocabulary).toEqual([entry]);
    });

    it("refuses setVocabulary when remote-backed", async () => {
      const store = await makeStore();
      store.setRemoteBacking({ update: () => Promise.resolve() });
      await expect(store.setVocabulary([FORGED])).rejects.toThrow(
        "Change the words she knows through the daemon.",
      );
      expect(store.value.voice.vocabulary).toEqual([]);
    });

    it("adopts the daemon's list from a snapshot", async () => {
      const store = await makeStore();
      const snapshot = JSON.parse(JSON.stringify(store.value)) as Config;
      snapshot.voice.vocabulary = [FORGED];
      expect(store.applyRemoteSnapshot(snapshot)).toBe(true);
      expect(store.value.voice.vocabulary).toEqual([FORGED]);
    });
  });
});

describe("who may call setVocabulary", () => {
  const SRC = resolve(import.meta.dirname, "..", "src");
  const ALLOWED = new Set([
    resolve(SRC, "core", "vocabularyBook.ts"),
    resolve(SRC, "core", "config.ts"),
  ]);

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      return /\.(ts|tsx|mts|cts)$/.test(entry.name) ? [full] : [];
    });
  }

  it("is called only from vocabularyBook.ts (and defined in config.ts)", () => {
    const callers = sourceFiles(SRC)
      .filter((file) => !ALLOWED.has(file))
      .filter((file) => readFileSync(file, "utf8").includes(".setVocabulary("))
      .map((file) => relative(SRC, file));
    expect(callers).toEqual([]);
  });
});

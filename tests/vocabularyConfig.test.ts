import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigStore } from "../src/core/config.ts";
import { MAX_VOCABULARY_ENTRIES } from "../src/core/vocabulary.ts";

describe("voice.vocabulary in the config", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function storeWith(content?: unknown): Promise<ConfigStore> {
    const dir = await mkdtemp(join(tmpdir(), "astra-vocab-config-"));
    dirs.push(dir);
    const file = join(dir, "config.json");
    if (content !== undefined) await writeFile(file, JSON.stringify(content), { mode: 0o600 });
    const store = new ConfigStore(file);
    await store.load();
    return store;
  }

  it("is empty in a fresh config", async () => {
    expect((await storeWith()).value.voice.vocabulary).toEqual([]);
  });

  it("keeps the valid entries only, capped, and the other voice settings", async () => {
    const good = {
      id: "a",
      term: "NSL",
      heardAs: ["en es el"],
      addedBy: "settings",
      addedAt: "2026-12-15T00:00:00.000Z",
    };
    const bad = { id: "b", term: "Kira", addedBy: "settings", addedAt: "x" };
    const copies = Array.from({ length: 300 }, () => good);
    const store = await storeWith({
      voice: { otherNames: ["Computer"], speed: 1.3, vocabulary: [good, bad, ...copies] },
    });
    const voice = store.value.voice;
    expect(voice.vocabulary).toHaveLength(MAX_VOCABULARY_ENTRIES);
    expect(voice.vocabulary.every((e) => e.term === "NSL")).toBe(true);
    expect(voice.otherNames).toEqual(["Computer"]);
    expect(voice.speed).toBe(1.3);
  });

  it("drops an entry with an over-limit field and loads the rest", async () => {
    const make = (term: string) => ({
      id: term,
      term,
      heardAs: ["x"],
      addedBy: "settings",
      addedAt: "2026-12-15T00:00:00.000Z",
    });
    const store = await storeWith({
      voice: { vocabulary: [make("ok"), make("t".repeat(41)), make("fine")] },
    });
    expect(store.value.voice.vocabulary.map((e) => e.term)).toEqual(["ok", "fine"]);
  });

  it("treats a non-list as empty", async () => {
    expect((await storeWith({ voice: { vocabulary: "no" } })).value.voice.vocabulary).toEqual([]);
  });
});

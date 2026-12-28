import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationArchive, type Remembered } from "../src/core/archive.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { HerStore } from "../src/core/store.ts";

/**
 * A search opens (decrypts) the turns whose vector is nearest first, and stops at the first one
 * that could no longer be among those returned. What it returns is what opening all of them does.
 */

const WORDS = ["harbor", "violin", "copper", "ticket", "winter", "garden", "engine", "letter"];

/**
 * A vector that says nothing of the words, all of them near one another: a turn with a word in
 * common is often a little further away than one without, and the word alone puts it in front.
 */
function vectorOf(text: string): Float32Array {
  let hash = 7;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) % 9_973;
  const angle = (hash / 9_973) * 0.75;
  return Float32Array.of(Math.cos(angle), Math.sin(angle));
}

let dir: string;
let db: HerStore;
let enc: EncryptedStore;
let archive: ConversationArchive;
let broken: "no" | "no model" | "not a number";

const embedder: Embedder = {
  embed: (texts) => {
    if (broken === "no model") return Promise.reject(new Error("offline"));
    if (broken === "not a number") {
      return Promise.resolve(texts.map(() => Float32Array.of(NaN, NaN)));
    }
    return Promise.resolve(texts.map(vectorOf));
  },
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-archive-"));
  broken = "no";
  enc = new EncryptedStore({ dataDir: dir, passphrase: "archive-best-first" });
  enc.verifyKeyAccess();
  db = await HerStore.open(join(dir, "her.db"), { encryptedStore: enc });
  archive = new ConversationArchive(join(dir, "conversations.jsonl"), embedder, undefined, db, {
    encryptedStore: enc,
  });
  await archive.load();
  for (let i = 0; i < 160; i += 1) {
    // Every fifteenth turn came while the model could not make a vector.
    broken = i % 15 === 7 ? "not a number" : i % 15 === 11 ? "no model" : "no";
    const [a, b, c] = [WORDS[i % 8], WORDS[(i * 3 + 1) % 8], WORDS[(i * 5 + 2) % 8]];
    await archive.add({
      at: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString(),
      said: `${a} and ${b}, number ${i}`,
      reply: `about ${c}`,
      outside: false,
      sourceKind: "owner_chat",
    });
  }
  broken = "no";
});
afterEach(async () => {
  vi.restoreAllMocks();
  db.close();
  await rm(dir, { recursive: true, force: true });
});

const brief = (found: Remembered[]): [string, number][] =>
  found.map(({ turn, score }) => [turn.said, score]);

describe("a search of old turns", () => {
  it("returns the same turns, in the same order, as one that opens them all", async () => {
    for (const mode of ["no", "no model", "not a number"] as const) {
      for (const query of ["harbor violin", "copper ticket winter", "number 42", "nothing known"]) {
        broken = mode;
        // With room for every turn it never stops early.
        const all = brief(await archive.search(query, 1_000));
        for (const limit of [1, 3, 10]) {
          expect(brief(await archive.search(query, limit)), `${mode}: ${query}`).toEqual(
            all.slice(0, limit),
          );
        }
      }
    }
    broken = "no";
    expect((await archive.search("harbor violin", 1_000)).length).toBeGreaterThan(10);
  });

  it("opens a part of the turns only", async () => {
    const opened = vi.spyOn(enc, "unsealField");
    await archive.search("harbor violin", 1_000);
    const all = opened.mock.calls.length;
    opened.mockClear();
    await archive.search("harbor violin", 3);
    expect(opened.mock.calls.length).toBeLessThan(all / 2);
  });

  it("still finds by its words a turn that was kept without a vector", async () => {
    // Number 11 came while there was no model: nothing but its words can find it.
    const words = `${WORDS[3]} ${WORDS[2]} ${WORDS[1]}`;
    const found = await archive.search(words, 1_000);
    expect(found.map(({ turn }) => turn.said)).toContain(`${WORDS[3]} and ${WORDS[2]}, number 11`);
  });
});

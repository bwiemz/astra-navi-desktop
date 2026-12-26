import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConversationArchive, historyBefore } from "../src/core/archive.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { HerStore } from "../src/core/store.ts";

/** Past exchanges page by page, from the newest back to the first one kept. */

const embedder = {
  embed: (texts: readonly string[]) => Promise.resolve(texts.map(() => new Float32Array(8))),
} as unknown as Embedder;

const at = (hour: number): string => new Date(Date.UTC(2026, 0, 1, hour)).toISOString();

const closing: (() => unknown)[] = [];
afterEach(async () => {
  while (closing.length > 0) await closing.pop()?.();
});

async function archiveOf(kind: "file" | "store" | "sealed"): Promise<ConversationArchive> {
  const dir = await mkdtemp(join(tmpdir(), "astra-history-"));
  closing.push(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "conversations.jsonl");
  if (kind === "file") return new ConversationArchive(file, embedder, 500);
  const sealed =
    kind === "sealed"
      ? new EncryptedStore({ dataDir: dir, passphrase: "a-long-passphrase-1" })
      : null;
  const options = sealed === null ? {} : { encryptedStore: sealed };
  const store = new HerStore(join(dir, "her.db"), options);
  closing.push(() => store.close());
  return new ConversationArchive(file, embedder, 500, store, options);
}

describe("past exchanges, page by page", () => {
  it.each(["file", "store", "sealed"] as const)("reaches the first one kept: %s", async (kind) => {
    const archive = await archiveOf(kind);
    await archive.load();
    for (let n = 0; n < 23; n += 1) {
      await archive.add({ at: at(n), said: `Question ${n}`, reply: "Yes.", outside: false });
    }
    const pages: string[][] = [];
    for (let before: string | undefined; ; ) {
      const page = archive.latest(10, before);
      if (page.length === 0) break;
      pages.push(page.map((turn) => turn.said));
      before = page[0]?.at;
    }
    expect(pages.map((page) => page.length)).toEqual([10, 10, 3]);
    expect(pages.reverse().flat()).toEqual(Array.from({ length: 23 }, (_, n) => `Question ${n}`));
    expect(archive.latest(2).map((turn) => turn.said)).toEqual(["Question 21", "Question 22"]);
    expect(archive.latest(0, at(5))).toEqual([]);
    expect(archive.latest(Number.NaN)).toEqual([]);
  });

  it("passes over a row that this store did not write, on every page", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-history-"));
    closing.push(() => rm(dir, { recursive: true, force: true }));
    const options = {
      encryptedStore: new EncryptedStore({ dataDir: dir, passphrase: "a-long-passphrase-1" }),
    };
    const store = new HerStore(join(dir, "her.db"), options);
    closing.push(() => store.close());
    const archive = new ConversationArchive(join(dir, "c.jsonl"), embedder, 500, store, options);
    await archive.load();
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    closing.push(() => warned.mockRestore());
    for (let n = 0; n < 6; n += 1) {
      await archive.add({ at: at(n), said: `Question ${n}`, reply: "Yes.", outside: false });
      store.run(
        "INSERT INTO turns (said, reply, meta) VALUES (?, ?, ?)",
        "INJECTED",
        "sure",
        JSON.stringify({ at: at(n), outside: 0 }),
      );
    }
    expect(archive.latest(4).map((turn) => turn.said)).toEqual(["Question 4", "Question 5"]);
    expect(archive.latest(3, at(4)).map((turn) => turn.said)).toEqual([
      "Question 1",
      "Question 2",
      "Question 3",
    ]);
  });

  it("looks at no more rows than were asked for when it is to give the newest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-history-"));
    closing.push(() => rm(dir, { recursive: true, force: true }));
    const store = new HerStore(join(dir, "her.db"));
    closing.push(() => store.close());
    const archive = new ConversationArchive(join(dir, "c.jsonl"), embedder, 500, store);
    await archive.load();
    for (let n = 0; n < 12; n += 1) {
      await archive.add({ at: at(n), said: `Question ${n}`, reply: "Yes.", outside: false });
    }
    const asked = vi.spyOn(store, "all");
    expect(archive.latest(4)).toHaveLength(4);
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("takes only a time as the end of a page", () => {
    expect(historyBefore("2026-01-01T05:00:00.000Z")).toBe(at(5));
    for (const raw of [undefined, null, 5, "", "yesterday", { at: 1 }]) {
      expect(historyBefore(raw)).toBeUndefined();
    }
  });
});

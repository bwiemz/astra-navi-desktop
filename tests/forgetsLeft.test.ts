import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationArchive } from "../src/core/archive.ts";
import { ForgetsLeft, type ForgetLeft } from "../src/core/brain/forgetsLeft.ts";
import type { EncryptedStore } from "../src/core/encryptedStore.ts";
import { HerStore } from "../src/core/store.ts";
import { asideCopies, damageSealedFile, sealedRig } from "./helpers/sealedAside.ts";

/** What a "forget that last message" leaves for her next start, and takes up again there. */

const cleanups: (() => unknown)[] = [];
beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => undefined));
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function rig(): Promise<{ dir: string; enc: EncryptedStore; open: () => ForgetsLeft }> {
  const { dir, enc, cleanup } = await sealedRig();
  cleanups.push(cleanup);
  return { dir, enc, open: () => new ForgetsLeft(join(dir, "conversation.json"), enc) };
}

const FILE = "forget-later.enc";
const LEFT: ForgetLeft = {
  since: "2026-12-24T09:00:00.000Z",
  until: Date.parse("2026-12-24T09:05:00.000Z"),
  said: "Call Marten",
  left: ["journal", "companionState"],
};
const busy = (): Promise<never> =>
  Promise.reject(Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" }));

describe("ForgetsLeft", () => {
  it("gives the next start what is left, once, and keeps no file when nothing is", async () => {
    const { dir, open } = await rig();
    const before = open();
    expect(await before.takeUp()).toEqual([]);
    await before.keep([]);
    expect(existsSync(join(dir, FILE))).toBe(false);
    await before.keep([LEFT]);
    expect([before.goesOnWith(LEFT.since), before.goesOnWith(undefined)]).toEqual([true, false]);
    expect(before.holdsWords).toBe(true);

    const after = open();
    expect(await after.takeUp()).toEqual([LEFT]);
    expect(await after.takeUp()).toEqual([]);
    const { since, until } = LEFT;
    await after.keep([{ since, until, left: ["journal"] }]);
    expect(after.holdsWords).toBe(false);
    await after.keep([]);
    expect(existsSync(join(dir, FILE))).toBe(false);
    expect(after.goesOnWith(LEFT.since)).toBe(false);
  });

  it("writes over nothing it could not read yet, and takes it up once it can", async () => {
    const { dir, enc, open } = await rig();
    const before = open();
    await before.takeUp();
    await before.keep([LEFT]);
    const read = vi.spyOn(enc, "readEncrypted").mockImplementation(busy);
    const after = open();
    await expect(after.takeUp()).rejects.toThrow("EBUSY");
    expect(after.holdsWords).toBe(true); // for all she knows
    await expect(after.keep([{ ...LEFT, left: ["notes"] }])).rejects.toThrow(FILE);
    read.mockRestore();
    expect(await after.takeUp()).toEqual([LEFT]);
    expect(readdirSync(dir).filter((name) => name.startsWith("forget-later"))).toEqual([FILE]);
  });

  it.each([
    ["damaged", null],
    ["of a newer version", JSON.stringify({ version: 2, forgets: [LEFT] })],
  ])("goes on without one that is %s, and keeps it aside", async (_how, text) => {
    const { dir, enc, open } = await rig();
    await enc.writeEncrypted(FILE, text ?? JSON.stringify({ version: 1, forgets: [LEFT] }));
    if (text === null) damageSealedFile(dir, FILE);
    const left = open();
    expect(await left.takeUp()).toEqual([]);
    expect(asideCopies(dir, FILE)).toHaveLength(1);
    await left.keep([LEFT]);
    expect(await open().takeUp()).toEqual([LEFT]);
  });
});

describe.each([
  ["her database", true],
  ["a file", false],
])("taking the exchanges of a time out of %s", (_where, inStore) => {
  it("leaves those before and after it, also when it is asked for again", async () => {
    const { dir, enc } = await rig();
    const sealed = { encryptedStore: enc };
    const db = inStore ? new HerStore(join(dir, "her.db"), sealed) : undefined;
    if (db) cleanups.push(() => db.close());
    const embedder = { embed: () => Promise.reject(new Error("no model")) };
    const file = join(dir, "conversations.jsonl");
    const archive = new ConversationArchive(file, embedder, 1000, db, sealed);
    await archive.load();
    const at = (minute: number): string => new Date(Date.UTC(2026, 11, 24, 9, minute)).toISOString();
    for (const [minute, said] of ["Alpha", "Beta", "Gamma"].entries()) {
      await archive.add({ at: at(minute), said, reply: "Yes.", outside: false });
    }
    for (let time = 0; time < 2; time += 1) {
      await archive.removeBetween(Date.parse(at(1)), Date.parse(at(1)) + 30_000);
      expect(archive.latest(9).map(({ said }) => said)).toEqual(["Alpha", "Gamma"]);
    }
    const again = new ConversationArchive(file, embedder, 1000, db, sealed);
    await again.load();
    expect(again.latest(9).map(({ said }) => said)).toEqual(["Alpha", "Gamma"]);
  });
});

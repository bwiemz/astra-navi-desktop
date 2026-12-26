import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConversationArchive } from "../src/core/archive.ts";
import {
  executeCryptographicErasure,
  previewCryptographicErasure,
  type ErasureCascadeSurfaces,
} from "../src/core/erasureCascade.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { compileErasureTokenMatcher } from "../src/core/memory/policy.ts";
import { HerStore } from "../src/core/store.ts";
import { sealedRig } from "./helpers/sealedAside.ts";

/**
 * An erase in the past exchanges of her.db, which keeps a long one cut to a length with "…" after
 * it: what goes, what stays, and that the preview he confirms says the same.
 */

const NAME = "Marten Holt";
const cleanups: (() => unknown)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Embed = () => Promise<Float32Array[]>;
const noNumbers: Embed = () => Promise.reject(new Error("no model"));

async function opened(sealed: boolean, embed: Embed = noNumbers) {
  const { dir, enc: key, cleanup } = await sealedRig();
  cleanups.push(cleanup);
  const enc = sealed ? { encryptedStore: key } : {};
  const db = new HerStore(join(dir, "her.db"), enc);
  cleanups.push(() => db.close());
  const memory = new MemoryStore(join(dir, "memory.json"), db, enc);
  await memory.load();
  const archive = new ConversationArchive(
    join(dir, "conversations.jsonl"),
    { embed },
    1000,
    db,
    enc,
  );
  await archive.load();
  let minute = 0;
  const keep = (said: string, reply: string): Promise<void> => {
    minute += 1;
    const at = new Date(Date.UTC(2026, 11, 24, 9, minute)).toISOString();
    return archive.add({ at, said, reply, outside: false });
  };
  return { dir, db, memory, archive, keep };
}

/** A text the app cuts right after `end`: `chars` long to there, and more words after it. */
const longTo = (end: string, chars: number, rest: string): string =>
  "word ".repeat(chars).slice(0, chars - end.length) + end + rest;

describe.each([
  ["sealed", true],
  ["plain", false],
])("an erase in the past exchanges (%s)", (_how, sealed) => {
  /** Previews and erases `term`; what the preview counted, and what is left. */
  async function erase(
    rig: Awaited<ReturnType<typeof opened>>,
    term: string,
    withMemory: boolean,
  ): Promise<{ previewed: number; lost: number; left: string[] }> {
    const surfaces: ErasureCascadeSurfaces = {
      herStore: rig.db,
      dataDir: rig.dir,
      ...(withMemory ? { memoryStore: rig.memory } : {}),
    };
    const before = rig.archive.latest(100).length;
    const { counts } = await previewCryptographicErasure({ matchTokens: [term], surfaces });
    expect(rig.archive.latest(100)).toHaveLength(before);
    await executeCryptographicErasure({
      targetIds: [],
      matchTokens: [term],
      reason: "he asked",
      requestedBy: "owner",
      surfaces,
    });
    const left = rig.archive.latest(100).map(({ said, reply }) => `${said} => ${reply}`);
    return { previewed: counts.turns, lost: before - left.length, left };
  }

  it.each([true, false])(
    "previews what goes, and takes nothing else (notes too: %s)",
    async (withMemory) => {
      const rig = await opened(sealed);
      await rig.keep("Who called?", longTo(" Marten H", 900, "olt did, about the boat."));
      await rig.keep(longTo(" call Marten Hol", 700, "t about the boat."), "Of course.");
      await rig.keep("Is Marten\nHolt in?", "He is.");
      await rig.keep("Let me think about Marten H…", "Take your time.");
      await rig.keep("Who is Marten Hill?", "A neighbour.");
      await rig.keep("Tell me a story", longTo(" a Smarten H", 900, "at was there."));
      const { previewed, lost, left } = await erase(rig, NAME, withMemory);
      expect({ previewed, lost }).toEqual({ previewed: 3, lost: 3 });
      expect(left.map((line) => line.split(" => ")[0])).toEqual([
        "Let me think about Marten H…",
        "Who is Marten Hill?",
        "Tell me a story",
      ]);
    },
  );

  it.each([true, false])(
    "keeps every exchange that never named him (notes too: %s)",
    async (withMemory) => {
      const rig = await opened(sealed);
      const everyday = [
        ["Let me think about the…", "Take your time."],
        ["I made coffee and…", "And what?"],
        ["I would love to, but…", "No pressure."],
        ["Is it a will…", "It is."],
      ] as const;
      for (const [said, reply] of everyday) await rig.keep(said, reply);
      await rig.keep("Tell me a story", longTo(" and then the", 900, " fox ran home."));
      await rig.keep(longTo(" I have coffee and", 700, " bread."), "Enjoy.");
      const before = rig.archive.latest(100).map(({ said, reply }) => `${said} => ${reply}`);

      for (const name of ["Willow Creek", "Butler", "Thelma Fox"]) {
        expect(await erase(rig, name, withMemory)).toMatchObject({ previewed: 0, lost: 0 });
      }
      const { previewed, lost, left } = await erase(rig, "Andrew Miller", withMemory);
      expect({ previewed, lost }).toEqual({ previewed: 0, lost: 0 });
      // Only the last piece of a word goes, where the app may have cut the name off in it.
      expect(left).toEqual([
        ...before.slice(0, 4),
        before[4]?.replace(/ the…$/, "…"),
        before[5]?.replace(/ and… => /, "… => "),
      ]);
    },
  );

  it("finds an exchange by its words after a piece was taken out of it, and not by the piece", async () => {
    const rig = await opened(sealed);
    await rig.keep("Zebras at night", longTo(" and Theo", 900, "dore came."));
    await rig.keep("How do I boil an egg?", "Ten minutes.");
    expect(await erase(rig, "Theodore", true)).toMatchObject({ previewed: 0, lost: 0 });
    const [stored] = rig.db.all<{ said: string }>("SELECT said FROM turns ORDER BY id");
    expect(stored?.said.startsWith("enc:v1:")).toBe(sealed);
    expect(await rig.archive.search("zebras night", 5)).toMatchObject([
      { turn: { said: "Zebras at night", at: "2026-12-24T09:01:00.000Z" } },
    ]);
    expect(await rig.archive.search("theo", 5)).toEqual([]);
  });
});

describe("an erase while an exchange is still being kept", () => {
  it("does the same to it as to one in her store", async () => {
    const waiting: ((numbers: Float32Array[]) => void)[] = [];
    const { archive, keep } = await opened(
      true,
      () => new Promise((resolve) => waiting.push(resolve)),
    );
    const kept = [
      keep(`${NAME} is diabetic`, "Noted."),
      keep("I met Marten H…", "Who?"),
      keep("Who called?", longTo(" Marten", 900, " Hill did.")),
    ];
    archive.eraseWaiting(compileErasureTokenMatcher([NAME]));
    for (const resolve of waiting) resolve([Float32Array.from([1, 0])]);
    await Promise.all(kept);
    const left = archive.latest(10);
    expect(left.map(({ said }) => said)).toEqual(["I met Marten H…", "Who called?"]);
    expect(left[1]?.reply).toMatch(/^word .* wor…$/);
  });
});

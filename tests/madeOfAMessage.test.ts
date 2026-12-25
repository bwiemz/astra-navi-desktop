import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { Learner, type JournalTurn } from "../src/core/learner.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { Recall } from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";
import { writtenFrom } from "../src/core/turnsBehind.ts";

/** "Forget that last message" takes what was made of that message out of her notes, and no more. */

const said = (text: string, reply: string | null = null) => ({ said: text, reply, did: [] });

describe("the turns a text may have been made from", () => {
  const boat = said("I am building a wooden boat called Kestrel with my sister Nora", "How lovely!");
  const egg = said("How long does an egg have to boil?", "Seven minutes in boiling water.");
  const loan = said("Marten will lend me 5000 euros for the boat", "Good that he can.");
  const all = [boat, egg, loan];
  const { behind, closest } = writtenFrom(all, ["Captain"]);

  it("are those that say a word of it", () => {
    expect(behind("Captain's sister Nora is building with him")).toEqual([boat]);
    expect(behind("Boil an egg")).toEqual([egg]);
    expect(behind("The boat")).toEqual([boat, loan]);
    expect(behind("Marten will lend euros for the boat Kestrel")).toEqual([boat, loan]);
  });

  it("are all of them, where she says it in words of her own", () => {
    expect(behind("Nora is building on borrowed money")).toEqual(all);
    expect(behind("Captain likes sailing")).toEqual(all);
    expect(behind("Captain")).toEqual(all);
    // "Not" is a word of its own here, though it means nothing where words are looked for.
    expect(behind("Nora is not building")).toEqual(all);
  });

  it("are the one she answered and the one after it, where only she said it", () => {
    expect(behind("Seven minutes")).toEqual([egg, loan]);
    const asks = said("I owe the bank a lot since spring", "Because of the divorce?");
    const yes = said("Yes, but keep that to yourself, please, whatever Nora may ask you");
    expect(writtenFrom([asks, yes, loan]).behind("The divorce")).toEqual([asks, yes]);
  });

  it("are also one that says next to nothing without the others", () => {
    const visit = said("My brother Marten is visiting, and I am getting a divorce");
    const same = said("He is as well");
    expect(writtenFrom([visit, same]).behind("Marten is getting a divorce")).toEqual([visit, same]);
  });

  it("are told apart in Japanese as well", () => {
    const cat = said("猫のミラは七歳です");
    const work = said("明日の会議は東京です");
    expect(writtenFrom([cat, work]).behind("猫のミラ")).toEqual([cat]);
    expect(writtenFrom([cat, work]).behind("艦長の猫はミラという")).toEqual([cat, work]);
  });

  it("the closest is the one that shares the most words, or the first of them", () => {
    expect(closest("Marten pays 5000 euros for the boat")).toBe(loan);
    expect(closest("The boat")).toBe(boat);
    expect(closest("Captain likes sailing")).toBe(boat);
    expect(writtenFrom([]).closest("The boat")).toBeUndefined();
  });
});

describe("what is made of a message", () => {
  const EARLIER = "2026-12-20T10:00:00.000Z";
  const LAST = "2026-12-20T11:00:00.000Z";
  const ASKED = Date.parse("2026-12-20T11:05:00.000Z");
  let dir: string;
  let db: HerStore;
  let memory: MemoryStore;
  let learner: Learner;
  let answer: string;
  let asked: string[];
  let newLearner: (keepsTalk?: boolean) => Learner;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-made-of-"));
    db = new HerStore(join(dir, "her.db"));
    memory = new MemoryStore(join(dir, "memory.json"), db);
    await memory.load();
    // Alike only when it is the same text, so that nothing is taken for known.
    const seen: string[] = [];
    const embed = (texts: readonly string[]): Promise<Float32Array[]> =>
      Promise.resolve(
        texts.map((text) => {
          if (!seen.includes(text)) seen.push(text);
          return new Float32Array(64).fill(0).fill(1, seen.indexOf(text), seen.indexOf(text) + 1);
        }),
      );
    const recall = new Recall(memory, { embed });
    asked = [];
    newLearner = (keepsTalk = false) =>
      new Learner({
        memory,
        recall,
        journalFile: join(dir, "journal.json"),
        quietMs: 60_000,
        keepsTalk: () => keepsTalk,
        ask: (_instructions, text) => {
          asked.push(text);
          return Promise.resolve(answer);
        },
      });
    learner = newLearner();
  });
  afterEach(async () => {
    await learner.dispose();
    db.close();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  const turn = (at: string, text: string): JournalTurn => ({
    at,
    said: text,
    reply: "I see.",
    did: [],
    turnId: `turn-${at}`,
  });
  const texts = (): string[] => memory.all().map((note) => note.text);
  const forgetLast = (): Promise<string[]> => memory.forgetCreatedSince(LAST, ASKED);

  it("goes though it was written up with an earlier one, and that one's stays", async () => {
    answer =
      "PROJECT: Captain is building a wooden boat called Kestrel\n" +
      "PROFILE: Captain is a diabetic and needs insulin";
    learner.record(turn(EARLIER, "I am building a wooden boat called Kestrel this winter"));
    learner.record(turn(LAST, "I am a diabetic, so I need my insulin at noon"));
    expect((await learner.reflect())?.facts).toHaveLength(2);
    const [boat] = memory.all();
    // Under a note stand the words of the message it is from, not of the first one that day.
    expect(memory.all().map((note) => note.sourceExcerpt)).toEqual([
      expect.stringContaining("Kestrel"),
      expect.stringContaining("diabetic"),
    ]);

    expect(await forgetLast()).toHaveLength(1);
    expect(memory.all()).toEqual([boat]);
    expect(JSON.stringify(db.all("SELECT * FROM memory_facts"))).not.toContain("insulin");
  });

  describe("written up with an earlier one in words of her own", () => {
    const OSLO = "My sister Anna moved to Oslo last week, and I helped her carry the boxes";
    const ILL = "She has breast cancer, and nobody else knows about it yet";
    const UP = [
      "TOPIC: Sister Anna",
      "- Anna moved to Oslo last week",
      "- Captain assisted with the move",
      "- Anna is seriously ill and Captain is worried",
    ].join("\n");
    const forgetIll = async (): Promise<string[]> => {
      await learner.forgetTurns(({ at }) => at === LAST);
      return forgetLast();
    };
    const points = (): string[] => memory.all().flatMap((note) => note.points);

    beforeEach(async () => {
      answer = UP;
      learner.record(turn(EARLIER, OSLO));
      learner.record(turn(LAST, ILL));
      await learner.reflect();
      expect(points()).toHaveLength(3);
      expect(learner.waiting).toBe(0);
    });

    it("goes with all that may be of it, and the rest is made again from the earlier one", async () => {
      expect(await forgetIll()).toHaveLength(1);
      expect(points()).toEqual(["Anna moved to Oslo last week"]);
      expect(learner.waiting).toBe(1);

      answer = "TOPIC: Sister Anna\n- Captain assisted with the move";
      asked = [];
      await learner.reflect();
      expect(asked).toEqual([expect.stringContaining(OSLO)]);
      expect(asked[0]).not.toMatch(/cancer|seriously ill/);
      expect(points()).toEqual(["Anna moved to Oslo last week", "Captain assisted with the move"]);
      expect(await forgetIll()).toEqual([]);
      expect(points()).toHaveLength(2);
    });

    it("is not made again once he changed what she made of that talk", async () => {
      await memory.forget(memory.all()[0]?.id ?? "");
      expect(await forgetIll()).toEqual([]);
      expect(learner.waiting).toBe(0);
    });

    it("leaves the talk for that in the journal only where his talks are kept", async () => {
      const onDisk = async (): Promise<string> =>
        (await readFile(join(dir, "journal.json"))).toString("utf8");
      expect(await onDisk()).not.toMatch(/Oslo|cancer/);

      await learner.dispose();
      learner = newLearner(true);
      learner.record(turn(EARLIER, OSLO));
      learner.record(turn(LAST, ILL));
      await learner.reflect();
      expect(await onDisk()).toMatch(/Oslo.*cancer/);
      await learner.dispose();
      // Also when she was closed in between.
      learner = newLearner(true);
      await learner.load();
      expect(learner.waiting).toBe(0);
      await forgetIll();
      expect(learner.waiting).toBe(1);
      expect(await onDisk()).not.toContain("cancer");

      // What was written up before is not kept beside a later stretch, nor past an erase.
      await learner.reflect();
      expect(await onDisk()).not.toContain("Oslo");
      learner.record(turn(EARLIER, OSLO));
      learner.record(turn(LAST, ILL));
      await learner.reflect();
      expect(await learner.purgeJournalForErasure(["cancer"])).toMatchObject({ purgedCount: 1 });
      expect(await onDisk()).not.toContain("cancer");
      await learner.clear();
      expect(await onDisk()).not.toContain("Oslo");
    });
  });

  it("leaves nothing to write up again when it shares no note with an earlier one", async () => {
    answer =
      "PROJECT: Captain is building a wooden boat called Kestrel\n" +
      "PROFILE: Captain is a diabetic and needs insulin";
    learner.record(turn(EARLIER, "I am building a wooden boat called Kestrel this winter"));
    learner.record(turn(LAST, "I am a diabetic, so I need my insulin at noon"));
    await learner.reflect();
    await learner.forgetTurns(({ at }) => at === LAST);
    expect(await forgetLast()).toHaveLength(1);
    expect(learner.waiting).toBe(0);
    // The one before it then goes the same way.
    await learner.forgetTurns(({ at }) => at === EARLIER);
    expect(await memory.forgetCreatedSince(EARLIER, ASKED)).toHaveLength(1);
    expect(texts()).toEqual([]);
  });

  it("stays when it is of an earlier message, though she wrote it up only now", async () => {
    answer = "PROJECT: Captain is building a wooden boat called Kestrel";
    learner.record(turn(EARLIER, `${"I am building a wooden boat called Kestrel. ".repeat(4)}`));
    await learner.reflect();
    const now = new Date(Date.now() + 1000);
    expect(await memory.forgetCreatedSince(new Date(Date.now() - 1000).toISOString())).toEqual([]);
    expect(await memory.forgetCreatedSince(EARLIER, now.getTime())).toHaveLength(1);
    expect(texts()).toEqual([]);
  });

  it("goes out of a topic she knew before, and the rest of the topic stays", async () => {
    answer = "TOPIC: Building the boat Kestrel\n- The hull needs a lot of sanding";
    learner.record(turn(EARLIER, "The hull of the boat Kestrel needs a lot of sanding. ".repeat(3)));
    await learner.reflect();
    answer = "TOPIC: Building the boat Kestrel\n- Marten Holt secretly lends 5000 euros for it";
    learner.record(turn(LAST, "Marten Holt will secretly lend me 5000 euros for the boat Kestrel"));
    await learner.reflect();
    const [topic] = memory.all();
    expect(topic?.points).toHaveLength(2);
    expect(topic?.sourceExcerpt).toContain("Marten");

    expect(await forgetLast()).toEqual([topic?.id]);
    expect(memory.all()).toMatchObject([
      { text: "Building the boat Kestrel", points: ["The hull needs a lot of sanding"] },
    ]);
    expect(memory.all()[0]?.sourceExcerpt).toBeUndefined();
    expect(memory.search("Marten euros")).toEqual([]);
    for (const table of ["memory_facts", "memory_words", "memory_trigrams"]) {
      expect(JSON.stringify(db.all(`SELECT * FROM ${table}`)).toLowerCase()).not.toContain("marten");
    }
  });

  it("is taken out of the file when it is forgotten again, had that been in use", async () => {
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    for (const again of ["message", "word", "excerpts"] as const) {
      const notes = new MemoryStore(join(dir, `${again}.json`), undefined, { encryptedStore: enc });
      await notes.load();
      const file = async (): Promise<string> =>
        (await enc.readEncrypted(`${again}.enc`)).toString("utf8");
      await notes.save({ kind: "fact", text: "The harbour closes at six", source: "user-edited" });
      const createdAt = LAST;
      const sourceExcerpt = "Between us, Marten pays";
      await notes.save({ kind: "fact", text: "Marten Holt lends him money", createdAt, sourceExcerpt });
      const forget = (): Promise<unknown> => {
        if (again === "message") return notes.forgetCreatedSince(LAST, ASKED);
        if (again === "excerpts") return notes.forgetExcerpts();
        return notes.purgeForErasureCascade({ matchTokens: ["Marten"] });
      };

      const inUse = Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      const write = vi.spyOn(enc, "writeEncrypted").mockRejectedValue(inUse);
      await expect(forget(), again).rejects.toThrow("EBUSY");
      expect(JSON.stringify(notes.allHistory()), again).not.toContain("Marten pays");
      write.mockRestore();
      await forget();
      expect(await file(), again).toContain("harbour");
      expect(await file(), again).not.toContain("Marten pays");
    }
  });

  it("goes with what it set aside coming back", async () => {
    await memory.applyPreferenceMutation({
      subject: "owner",
      field: "editor",
      value: "VS Code",
      source: "learned",
      provenanceClass: "agent_inferred",
      source_event: { at: EARLIER },
    });
    answer = "TRIPLE: owner | editor | Zed | preference";
    learner.record(turn(LAST, "By the way, I switched to Zed for good, I prefer it to anything"));
    await learner.reflect();
    expect(memory.all().find((note) => !note.validUntil)?.value).toBe("Zed");

    expect(await forgetLast()).toHaveLength(1);
    expect(memory.all().map(({ value, validUntil }) => [value, validUntil])).toEqual([
      ["VS Code", null],
    ]);
  });

  it("goes though he edited it, and what he wrote in by hand stays", async () => {
    const { memory: note } = await memory.save({ kind: "profile", text: "He has diabetis" });
    await memory.update(note.id, "He has diabetes, type 1");
    await memory.save({ kind: "fact", text: "My blood type is O negative", source: "user-edited" });
    await memory.save({ kind: "fact", text: "He told the phone about Oslo", source: "imported" });
    const { memory: same } = await memory.save({ kind: "fact", text: "The spare key is outside" });
    await memory.save({ kind: "fact", text: "The spare key is outside", source: "user-edited" });

    const since = new Date(Date.now() - 60_000).toISOString();
    // The note, and the wording he replaced.
    expect(await memory.forgetCreatedSince(since)).toHaveLength(2);
    expect(texts()).toEqual([
      "My blood type is O negative",
      "He told the phone about Oslo",
      same.text,
    ]);
  });

  it("is off the disk by the next try when the file was busy, a lost point as well", async () => {
    await memory.learn("topic", "The boat", ["Needs sanding"], { behind: () => [EARLIER] });
    await memory.learn("topic", "The boat", ["Marten pays for it"], { behind: () => [LAST] });
    const persist = vi.spyOn(memory as unknown as { persist(): Promise<void> }, "persist");
    persist.mockRejectedValueOnce(new Error("EBUSY"));
    await expect(forgetLast()).rejects.toThrow("EBUSY");
    expect(memory.all()[0]?.points).toEqual(["Needs sanding"]);
    expect(await forgetLast()).toEqual([]);
    const again = new MemoryStore(join(dir, "memory.json"));
    await again.load();
    expect(again.all()[0]?.points).toEqual(["Needs sanding"]);
  });
});

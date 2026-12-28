import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationArchive } from "../src/core/archive.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MemoryStore, type Memory } from "../src/core/memory.ts";
import { Recall } from "../src/core/recall.ts";
import { keyedDigest } from "../src/core/sealedColumns.ts";
import { HerStore, packVector } from "../src/core/store.ts";

/**
 * her.db mirrors the sealed note file: a row a note and an edge, and two search indexes. A start
 * writes only the rows that are not what they should be, a question goes on with the edges and
 * the exclusion verdicts of the last one. What is held here is that neither ever shows: not after
 * damage, an erasure, a new rule, a moved link or another program's write.
 */

const NO_MODEL: Embedder = { embed: () => Promise.reject(new Error("offline")) };
const PASSPHRASE = "memory-index-upkeep";

interface Home {
  db: HerStore;
  memory: MemoryStore;
  recall: Recall;
  enc: EncryptedStore | null;
}

let dir: string;
const open: Home[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-index-"));
});
afterEach(async () => {
  for (const home of open.splice(0)) home.db.close();
  await rm(dir, { recursive: true, force: true });
});

async function start(sealed = true, policy?: ExclusionPolicy): Promise<Home> {
  const enc = sealed ? new EncryptedStore({ dataDir: dir, passphrase: PASSPHRASE }) : null;
  enc?.verifyKeyAccess();
  const db = await HerStore.open(join(dir, "her.db"), enc ? { encryptedStore: enc } : {});
  const memory = new MemoryStore(join(dir, "memory.json"), db, enc ? { encryptedStore: enc } : {});
  await memory.load().catch((error: unknown) => {
    // Windows deletes no file that is still open.
    db.close();
    throw error;
  });
  if (policy) memory.setExclusionPolicy(policy);
  const home = { db, memory, recall: new Recall(memory, NO_MODEL, db), enc };
  open.push(home);
  return home;
}

function stop(home: Home): void {
  open.splice(open.indexOf(home), 1);
  home.db.close();
}

function note(id: string, text: string, more: Partial<Memory> = {}): Memory {
  return {
    id,
    kind: "fact",
    text,
    provenanceClass: "owner_direct",
    source: "explicit",
    ingestedAt: "2026-01-01T00:00:00.000Z",
    ...more,
  } as Memory;
}

const ROWS = {
  memory_facts: "SELECT * FROM memory_facts ORDER BY id",
  memory_edges: "SELECT * FROM memory_edges ORDER BY id",
  memory_words: "SELECT id, words FROM memory_words ORDER BY id",
  memory_trigrams: "SELECT id, words FROM memory_trigrams ORDER BY id",
} as const;

function rowsOf(db: HerStore): Record<string, unknown[]> {
  return Object.fromEntries(
    Object.entries(ROWS).map(([table, sql]) => [table, db.hasTable(table) ? db.all(sql) : []]),
  );
}

async function noteFile({ enc }: Home): Promise<string> {
  return enc
    ? enc.readEncryptedSync("memory.enc").toString("utf8")
    : await readFile(join(dir, "memory.json"), "utf8");
}

/** What the word index gives for a word, straight from the table. */
async function found(home: Home, query: string): Promise<string[]> {
  const { results } = await home.recall.hybridSearch(query, {
    allowLexicalFallback: true,
    limit: 50,
    nowMs: Date.parse("2026-02-01T00:00:00.000Z"),
  });
  return results.map((result) => result.memory.id);
}

const NOTES = [
  note("printer", "The printer in the hallway is a Brother", { subject: "Printer" }),
  note("tea", "He drinks genmaicha tea in the morning", { subject: "Sam", field: "drink" }),
  note("old", "The hallway was blue", { validUntil: "2026-01-02T00:00:00.000Z" }),
];

async function withNotes(sealed: boolean): Promise<void> {
  const home = await start(sealed);
  for (const each of NOTES) await home.memory.save(each);
  await home.memory.addGraphEdge({
    sourceEntity: "Sam",
    relation: "drinks",
    targetEntity: "genmaicha",
    provenanceClass: "owner_direct",
  });
  stop(home);
}

describe.each([
  { kind: "sealed", sealed: true },
  { kind: "plain", sealed: false },
])("the rows of her notes at a start, $kind", ({ sealed }) => {
  it("are left as they are when nothing changed", async () => {
    await withNotes(sealed);
    const first = await start(sealed);
    const before = rowsOf(first.db);
    expect(before["memory_facts"]).toHaveLength(NOTES.length);
    expect(before["memory_edges"]).toHaveLength(1);
    stop(first);

    const again = await start(sealed);
    // Sealed anew, even an equal text would be stored differently.
    expect(rowsOf(again.db)).toEqual(before);
    expect(await found(again, "hallway printer")).toContain("printer");
  });

  const damages: { what: string; sql: string }[] = [
    // Another row's text, which is sealed where hers is and does not open here.
    {
      what: "a note has another note's text",
      sql: "UPDATE memory_facts SET text = (SELECT text FROM memory_facts WHERE id = 'printer') WHERE id = 'tea'",
    },
    { what: "a note's row is missing", sql: "DELETE FROM memory_facts WHERE id = 'tea'" },
    {
      what: "a note has another note's meta",
      sql: "UPDATE memory_facts SET meta = (SELECT meta FROM memory_facts WHERE id = 'printer') WHERE id = 'tea'",
    },
    { what: "an index row is missing", sql: "DELETE FROM memory_words WHERE id = 'tea'" },
    {
      what: "an index row has another note's words",
      sql: "UPDATE memory_words SET words = (SELECT words FROM memory_words WHERE id = 'printer') WHERE id = 'tea'",
    },
    {
      what: "an index row is there twice",
      sql: "INSERT INTO memory_words (id, words) SELECT id, words FROM memory_words WHERE id = 'tea'",
    },
    { what: "an edge's row is missing", sql: "DELETE FROM memory_edges" },
  ];
  it.each(damages)("are written again where $what", async ({ sql }) => {
    await withNotes(sealed);
    const whole = await start(sealed);
    // The words are stored the same each time; a text is sealed anew, so it is compared opened.
    const rows = ({ db, memory, enc }: Home) => ({
      words: rowsOf(db)["memory_words"],
      facts: Object.fromEntries(
        memory
          .sqlFactsSnapshot()
          .map(({ id, text, valid_from }) => [
            id,
            [enc ? enc.unsealField(text, `fact:${id}:text`) : text, valid_from],
          ]),
      ),
    });
    const before = rows(whole);
    stop(whole);
    const raw = new DatabaseSync(join(dir, "her.db"));
    raw.exec(sql);
    raw.close();

    const home = await start(sealed);
    // Before any question: the first one looks after the word index too.
    expect(rows(home)).toEqual(before);
    expect(await found(home, "genmaicha")).toContain("tea");
    expect(home.memory.getEdges().map((edge) => edge.targetEntity)).toEqual(["genmaicha"]);
    const after = rowsOf(home.db);
    expect(after["memory_words"]?.map((row) => (row as { id: string }).id)).toEqual([
      ...NOTES.map((each) => each.id)
        .filter((id) => id !== "old")
        .sort(),
    ]);
    stop(home);
    expect(rowsOf((await start(sealed)).db)).toEqual(after);
  });

  it("follow a note file that says something else", async () => {
    await withNotes(sealed);
    const file = join(dir, sealed ? "memory.enc" : "memory.json");
    const spare = await readFile(file);
    const home = await start(sealed);
    await home.memory.update("tea", "He drinks oolong now");
    expect(await found(home, "oolong")).toContain("tea");
    stop(home);
    await writeFile(file, spare);

    const earlier = await start(sealed);
    expect(await found(earlier, "genmaicha")).toContain("tea");
    expect(await found(earlier, "oolong")).not.toContain("tea");
  });

  it("find the same notes in the same order as a copy built from nothing", async () => {
    let home = await start(sealed);
    const words = ["garden", "engine", "letter", "winter", "copper", "ticket", "violin"];
    // All at once: they share the writes of the note file.
    const every = (step: number, from: number, change: (i: number) => Promise<unknown>) =>
      Promise.all(
        Array.from({ length: Math.ceil((120 - from) / step) }, (_, k) => change(from + k * step)),
      );
    await every(1, 0, (i) =>
      home.memory.save(
        note(`n${i}`, `${words[i % 7]} ${words[(i * 3) % 7]} note number${i} shared`),
      ),
    );
    await every(7, 0, (i) => home.memory.update(`n${i}`, `changed garden number${i} shared`));
    await every(11, 3, (i) => home.memory.forget(`n${i}`));
    const questions = ["shared garden", "winter ticket", "number42 shared", "changed violin"];
    const answers = async (): Promise<string[][]> => {
      const all: string[][] = [];
      for (const question of questions) all.push(await found(home, question));
      return all;
    };
    const now = await answers();
    expect(now.flat().length).toBeGreaterThan(30);
    stop(home);
    home = await start(sealed);
    expect(await answers()).toEqual(now);
    stop(home);

    const raw = new DatabaseSync(join(dir, "her.db"));
    raw.exec("DELETE FROM memory_facts; DELETE FROM memory_words;");
    if (!sealed) raw.exec("DELETE FROM memory_trigrams;");
    raw.close();
    home = await start(sealed);
    expect(await answers()).toEqual(now);
  });

  it("are gone with an erased note, from every table", async () => {
    await withNotes(sealed);
    const home = await start(sealed);
    const edge = home.memory.getEdges()[0];
    expect(edge?.targetEntity).toBe("genmaicha");
    await home.memory.purgeForErasureCascade({ matchTokens: ["genmaicha"] });
    expect(home.memory.getEdges()).toEqual([]);
    for (const [table, rows] of Object.entries(rowsOf(home.db))) {
      expect(JSON.stringify(rows), table).not.toContain('"tea"');
    }
    expect(rowsOf(home.db)["memory_edges"]).toEqual([]);
    expect(await found(home, "genmaicha tea")).not.toContain("tea");
    stop(home);
    const again = await start(sealed);
    expect(again.memory.getEdges()).toEqual([]);
    expect(rowsOf(again.db)["memory_edges"]).toEqual([]);
  });

  it.each([
    { by: "a word", criteria: { matchTokens: ["weller"] } },
    { by: "its area", criteria: { compartmentId: "doctors" } },
  ])("stay gone where $by takes out an edge and no note", async ({ criteria }) => {
    await withNotes(sealed);
    const home = await start(sealed);
    await home.memory.addGraphEdge({
      sourceEntity: "Sam",
      relation: "sees",
      targetEntity: "Doctor Weller",
      namespace: "doctors",
      provenanceClass: "owner_direct",
    });
    const targets = ({ memory }: Home) => memory.getEdges().map((edge) => edge.targetEntity);
    expect(targets(home)).toEqual(["genmaicha", "doctor weller"]);
    const backup = join(dir, "pre-migration.memory.1.enc");
    await writeFile(backup, "older data");

    await home.memory.purgeForErasureCascade(criteria);
    expect(targets(home)).toEqual(["genmaicha"]);
    expect(await noteFile(home)).not.toContain("weller");
    expect(existsSync(backup)).toBe(false);
    stop(home);
    const again = await start(sealed);
    expect(targets(again)).toEqual(["genmaicha"]);
    expect(rowsOf(again.db)["memory_edges"]).toHaveLength(1);
    expect(again.memory.all().map((each) => each.id)).toContain("tea");
  });

  /** Rows of a note and an edge that the note file, put back as it was, does not name. */
  async function withStrays(): Promise<Record<string, unknown[]>> {
    await withNotes(sealed);
    const file = join(dir, sealed ? "memory.enc" : "memory.json");
    const spare = await readFile(file);
    const home = await start(sealed);
    const before = rowsOf(home.db);
    await home.memory.save(note("stray", "Doctor Weller called"));
    home.db.run(
      "INSERT INTO memory_vectors (id, kind, hash, vector) VALUES ('stray', 'passage', ?, ?)",
      home.enc ? keyedDigest(home.enc, "memory-vector", "stray") : "stray",
      packVector(new Float32Array([1, 0]), home.enc),
    );
    await home.memory.addGraphEdge({
      sourceEntity: "Sam",
      relation: "sees",
      targetEntity: "Doctor Weller",
      provenanceClass: "owner_direct",
    });
    stop(home);
    await writeFile(file, spare);
    return before;
  }

  it("go where the note file does not name them, and the others stay as they are", async () => {
    const before = await withStrays();
    const home = await start(sealed);
    expect(rowsOf(home.db)).toEqual(before);
    expect(home.db.all("SELECT id FROM memory_vectors WHERE id = 'stray'")).toEqual([]);
    expect(home.memory.getEdges().map((edge) => edge.targetEntity)).toEqual(["genmaicha"]);
    expect(await found(home, "genmaicha")).toContain("tea");
  });

  it("stay where there is no note file, or one that cannot be read", async () => {
    await withStrays();
    const file = join(dir, sealed ? "memory.enc" : "memory.json");
    const ids = (): unknown[] => {
      const raw = new DatabaseSync(join(dir, "her.db"), { readOnly: true });
      try {
        return raw.prepare("SELECT id FROM memory_facts ORDER BY id").all();
      } finally {
        raw.close();
      }
    };
    const all = ids();
    expect(all).toHaveLength(NOTES.length + 1);
    await writeFile(file, "damaged");
    await expect(start(sealed)).rejects.toThrow();
    expect(ids()).toEqual(all);
    await unlink(file);
    stop(await start(sealed));
    expect(ids()).toEqual(all);
  });
});

describe("an erasure by a word that only a talk holds", () => {
  it("reaches the copies kept from migrations, and leaves them where nothing matches", async () => {
    await withNotes(true);
    const { db, memory } = await start(true);
    const talks = new ConversationArchive(join(dir, "turns.jsonl"), NO_MODEL, 100, db);
    await talks.add({
      at: "2026-01-01T00:00:00.000Z",
      said: "When does Doctor Weller open?",
      reply: "At nine.",
      outside: false,
    });
    expect(db.all("SELECT id FROM turns")).toHaveLength(1);
    const backup = join(dir, "pre-migration.memory.1.enc");
    await writeFile(backup, "older data");
    await memory.purgeForErasureCascade({ matchTokens: ["nobody"] });
    expect(existsSync(backup)).toBe(true);
    await memory.purgeForErasureCascade({ matchTokens: ["weller"] });
    expect(db.all("SELECT id FROM turns")).toEqual([]);
    expect(existsSync(backup)).toBe(false);
  });
});

describe("the vectors of the meaning model", () => {
  it("stay across a start and are worked out again only for a note that changed", async () => {
    const asked: string[][] = [];
    const model: Embedder = {
      embed: async (texts) => {
        asked.push([...texts]);
        return texts.map((text) => new Float32Array([text.length, 1]));
      },
    };
    for (const sealed of [true, false]) {
      const digests = (home: Home): { id: string; hash: string }[] =>
        home.db.all("SELECT id, hash FROM memory_vectors WHERE kind = 'passage' ORDER BY id");
      let home = await start(sealed);
      await home.memory.save(note("a", "He grows basil"));
      await home.memory.save(note("b", "He plays the oud"));
      asked.length = 0;
      await new Recall(home.memory, model, home.db).warm();
      expect(asked.flat()).toHaveLength(2);
      const written = digests(home);
      // The form of the digest is what makes a stored vector her note's: another one, and every
      // vector would be worked out again.
      const { enc } = home;
      const form = (text: string): string =>
        enc ? keyedDigest(enc, "memory-vector", text) : createHash("sha256").update(text).digest("hex");
      expect(written.map((row) => row.hash).sort()).toEqual(asked.flat().map(form).sort());
      stop(home);

      home = await start(sealed);
      asked.length = 0;
      await new Recall(home.memory, model, home.db).warm();
      expect(asked).toEqual([]);
      expect(digests(home)).toEqual(written);
      await home.memory.update("b", "He plays the lute");
      await new Recall(home.memory, model, home.db).warm();
      expect(asked.flat()).toEqual([expect.stringContaining("lute")]);
      stop(home);
      for (const name of await readdir(dir)) await rm(join(dir, name), { recursive: true });
    }
  });
});

describe("a change of her key", () => {
  it("leaves one row an active note in the word index, and finds what it found", async () => {
    await withNotes(true);
    let home = await start(true);
    const { memory } = home;
    await Promise.all(
      Array.from({ length: 40 }, (_, i) => memory.save(note(`n${i}`, `garden number${i}`))),
    );
    await home.memory.forget("n7");
    const garden = await found(home, "garden");
    const before = home.db.all("SELECT id FROM memory_words ORDER BY id");
    expect(home.memory.getEdges()).toHaveLength(1);
    await home.enc?.rotateKey(PASSPHRASE);
    expect(home.db.all("SELECT id FROM memory_words ORDER BY id")).toEqual(before);
    expect(await found(home, "garden")).toEqual(garden);
    expect(home.memory.getEdges().map((edge) => edge.targetEntity)).toEqual(["genmaicha"]);
    stop(home);

    home = await start(true);
    expect(home.db.all("SELECT id FROM memory_words ORDER BY id")).toEqual(before);
    expect(await found(home, "garden")).toEqual(garden);
    expect(await found(home, "number7")).not.toContain("n7");
    expect(home.memory.getEdges().map((edge) => edge.targetEntity)).toEqual(["genmaicha"]);
  });
});

describe("edges kept between questions", () => {
  it("are what the note file says after a start, not what somebody wrote into the row", async () => {
    await withNotes(false);
    const raw = new DatabaseSync(join(dir, "her.db"));
    raw.exec("UPDATE memory_edges SET target_entity = 'coffee'");
    raw.close();
    const { memory } = await start(false);
    expect(memory.getEdges().map((edge) => edge.targetEntity)).toEqual(["genmaicha"]);
  });

  it("follow a write of another connection, and are nobody's to change", async () => {
    await withNotes(false);
    const home = await start(false);
    const served = home.memory.getEdges();
    expect(served).toHaveLength(1);
    if (served[0]) served[0].targetEntity = "changed by a caller";
    expect(home.memory.getEdges()[0]?.targetEntity).toBe("genmaicha");

    const other = new DatabaseSync(join(dir, "her.db"));
    other.exec("UPDATE memory_edges SET target_entity = 'sencha'");
    expect(home.memory.getEdges()[0]?.targetEntity).toBe("sencha");
    other.exec("DELETE FROM memory_edges");
    other.close();
    expect(home.memory.getEdges()).toEqual([]);
  });

  it("are not kept from inside a change that is taken back", async () => {
    await withNotes(false);
    const { db, memory } = await start(false);
    expect(() =>
      db.together(() => {
        db.run("UPDATE memory_edges SET target_entity = 'never'");
        expect(memory.getEdges()[0]?.targetEntity).toBe("never");
        throw new Error("taken back");
      }),
    ).toThrow("taken back");
    expect(memory.getEdges()[0]?.targetEntity).toBe("genmaicha");
  });

  it("have a stamp that any change moves, and none in a transaction or once closed", async () => {
    const { db } = await start(false);
    const first = db.changeStamp();
    expect(first).not.toBeNull();
    expect(db.changeStamp()).toBe(first);
    db.run("INSERT INTO memory_words (id, words) VALUES ('a', 'b')");
    expect(db.changeStamp()).not.toBe(first);
    db.together(() => expect(db.changeStamp()).toBeNull());
    db.close();
    expect(db.changeStamp()).toBeNull();
  });
});

describe("deleteRowsOf", () => {
  it("takes out the rows named and no other, also none and many", async () => {
    const { db } = await start(false);
    const add = (id: string): void => {
      db.run("INSERT INTO memory_words (id, words) VALUES (?, 'word')", id);
    };
    const ids = Array.from({ length: 2_000 }, (_, i) => `row "${i}", it's`);
    db.together(() => ids.forEach(add));
    db.deleteRowsOf("memory_words", "id", []);
    expect(db.all("SELECT id FROM memory_words")).toHaveLength(2_000);
    db.deleteRowsOf("memory_words", "id", ids.slice(1));
    expect(db.all("SELECT id FROM memory_words")).toEqual([{ id: ids[0] }]);
  });
});

describe("exclusion verdicts kept between questions", () => {
  const policyFor = (rules: ConstructorParameters<typeof ExclusionPolicy>[0]): ExclusionPolicy =>
    new ExclusionPolicy({ home: dir, workspace: join(dir, "work"), dataDir: dir, ...rules });

  it("end with a rule that is added and come back when it is removed", async () => {
    const policy = policyFor({});
    await withNotes(true);
    const home = await start(true, policy);
    await home.memory.save(note("firm", "Acme pays the invoices", { tags: ["app:acme"] }));
    expect(await found(home, "acme invoices")).toEqual(["firm"]);
    expect(home.db.all("SELECT id FROM memory_words WHERE id = 'firm'")).toHaveLength(1);

    const { id } = policy.addRule({ apps: ["acme"] });
    expect(await found(home, "acme invoices")).toEqual([]);
    expect(home.db.all("SELECT id FROM memory_words WHERE id = 'firm'")).toEqual([]);

    expect(policy.removeRule(id)).toBe(true);
    expect(await found(home, "acme invoices")).toEqual(["firm"]);
  });

  it.runIf(process.platform !== "win32")(
    "follow a link that is made, turned to a private folder and taken away",
    async () => {
      const secret = join(dir, "private");
      const plain = join(dir, "plain");
      const link = join(dir, "seen");
      await mkdir(secret);
      await mkdir(plain);
      const policy = policyFor({ paths: [`${secret}/**`] });
      const about = note("file", "the plan", { subject: join(link, "plan.txt") });
      expect(policy.isMemoryExcluded(about)).toBe(false);
      await symlink(secret, link);
      expect(policy.isMemoryExcluded(about)).toBe(true);
      await unlink(link);
      await symlink(plain, link);
      expect(policy.isMemoryExcluded(about)).toBe(false);
      await unlink(link);
      await symlink(secret, link);
      expect(policy.isMemoryExcluded(about)).toBe(true);
    },
  );

  it("follow a note that is changed in place", () => {
    const policy = policyFor({ apps: ["acme"], paths: [`${join(dir, "private")}/**`] });
    const about = note("firm", "pays the invoices", { tags: ["work"] });
    expect(policy.isMemoryExcluded(about)).toBe(false);
    about.tags?.push("app:acme");
    expect(policy.isMemoryExcluded(about)).toBe(true);
    about.tags?.pop();
    expect(policy.isMemoryExcluded(about)).toBe(false);
    about.value = join(dir, "private", "invoice.txt");
    expect(policy.isMemoryExcluded(about)).toBe(true);
  });
});

describe.runIf(process.platform === "linux")("a rule about a folder with capital letters", () => {
  it("holds for edges and for a note's subject, which lose their capitals", async () => {
    const policy = new ExclusionPolicy({
      home: dir,
      workspace: join(dir, "work"),
      dataDir: dir,
      paths: ["/home/u/Private/**"],
    });
    const { memory } = await start(true);
    for (const targetEntity of ["/home/u/Private/Plan.txt", "/home/u/Public/Plan.txt"]) {
      await memory.addGraphEdge({
        sourceEntity: "Sam",
        relation: "wrote",
        targetEntity,
        provenanceClass: "owner_direct",
      });
    }
    expect(memory.getEdges()).toHaveLength(2);
    memory.setExclusionPolicy(policy);
    expect(memory.getEdges().map((edge) => edge.targetEntity)).toEqual(["/home/u/public/plan.txt"]);
    expect(policy.isMemoryExcluded(note("a", "x", { subject: "/home/u/private/plan.txt" }))).toBe(
      true,
    );
  });

  it("holds for a file only as it is written: Linux tells the two folders apart", () => {
    const policy = new ExclusionPolicy({
      home: dir,
      workspace: join(dir, "work"),
      dataDir: dir,
      paths: ["/home/u/Private/**"],
    });
    expect(policy.isExcluded({ path: "/home/u/Private/plan.txt" })).toBe(true);
    expect(policy.isExcluded({ path: "/home/u/private/plan.txt" })).toBe(false);
  });
});

describe("saving many notes at once", () => {
  it("writes the file twice, and each promise waits for a file with its note in it", async () => {
    const { memory, enc } = await start(true);
    if (!enc) throw new Error("sealed");
    const write = vi.spyOn(enc, "writeEncrypted");
    const inFile = (): string[] =>
      (
        JSON.parse(enc.readEncryptedSync("memory.enc").toString("utf8")) as { memories: Memory[] }
      ).memories.map((each) => each.id);
    const saves = Array.from({ length: 20 }, async (_, i) => {
      await memory.save(note(`many${i}`, `note ${i}`));
      expect(inFile()).toContain(`many${i}`);
    });
    await Promise.all(saves);
    const writes = write.mock.calls.filter(([name]) => name === "memory.enc").length;
    expect(writes).toBeGreaterThanOrEqual(1);
    expect(writes).toBeLessThanOrEqual(3);
    expect(inFile()).toHaveLength(20);
  });

  it("writes a note that comes during a write with the next one, not with that", async () => {
    const { memory, enc } = await start(true);
    if (!enc) throw new Error("sealed");
    const real = enc.writeEncrypted.bind(enc);
    let begun: () => void = () => undefined;
    let goOn: () => void = () => undefined;
    const writing = new Promise<void>((resolve) => (begun = resolve));
    const held = new Promise<void>((resolve) => (goOn = resolve));
    vi.spyOn(enc, "writeEncrypted").mockImplementationOnce(async (name, content) => {
      begun();
      await held;
      return real(name, content);
    });
    const first = memory.save(note("first", "one"));
    await writing;
    const second = memory.save(note("second", "two"));
    goOn();
    await first;
    await second;
    const file = JSON.parse(enc.readEncryptedSync("memory.enc").toString("utf8")) as {
      memories: Memory[];
    };
    expect(file.memories.map((each) => each.id).sort()).toEqual(["first", "second"]);
  });

  it("tells every caller whose note did not reach the disk, and writes it with the next", async () => {
    const { memory, enc } = await start(true);
    if (!enc) throw new Error("sealed");
    const write = vi.spyOn(enc, "writeEncrypted");
    write.mockRejectedValue(new Error("disk full"));
    const results = await Promise.allSettled([
      memory.save(note("a", "one")),
      memory.save(note("b", "two")),
      memory.save(note("c", "three")),
    ]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);
    write.mockRestore();
    await memory.save(note("d", "four"));
    stop(open[0] as Home);
    const ids = (await start(true)).memory.all().map((each) => each.id);
    expect(ids.sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("indents the plain file, which he can read, and not the sealed one", async () => {
    const plain = await start(false);
    await plain.memory.save(note("a", "one"));
    expect(await readFile(join(dir, "memory.json"), "utf8")).toContain('\n  "memories"');
    stop(plain);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    const sealed = await start(true);
    await sealed.memory.save(note("a", "one"));
    expect(sealed.enc?.readEncryptedSync("memory.enc").toString("utf8")).not.toContain("\n");
  });
});

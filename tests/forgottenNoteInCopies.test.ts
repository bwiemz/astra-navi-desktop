import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationArchive } from "../src/core/archive.ts";
import { DreamingJournal } from "../src/core/dreamingJournal.ts";
import type * as DurableFile from "../src/core/durableFile.ts";
import type * as NoFollowOpen from "../src/core/noFollowOpen.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { olderCopies } from "../src/core/erasurePlaces.ts";
import { erasedHolding } from "../src/core/erasureLiveSurfaces.ts";
import { FORGET_IN_COPIES_FILE } from "../src/core/memory/notesInCopies.ts";
import { MemoryStore, type Memory } from "../src/core/memory.ts";
import { MEMORY_OS_SEALED_FILE, MemoryOsStore, type MemoryOsState } from "../src/core/memoryOs.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { writeSealedPreRestoreCopy } from "../src/core/profileBackup/cryptoAndFiles.ts";
import {
  databaseFromBytes,
  openPreRestoreCopy,
  preRestoreCopies,
  rewritePreRestoreCopy,
} from "../src/core/profileBackup/preRestoreCopies.ts";
import { ensureLocalCopyKey, localCopySealer } from "../src/core/snapshotVault.ts";
import { HerStore } from "../src/core/store.ts";
import { windowsSystemProgram } from "../src/core/windowsPrograms.ts";
import { EVERYTHING } from "../src/core/wordsKept.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { judgeFile } from "./helpers/zpDataDir.ts";

/**
 * A note he has her forget also goes from the copies a profile restore kept of what it replaced
 * (`pre-restore-backups/`), and nothing else does.
 */

const FOLDER = `r-${"a".repeat(32)}`;
/** The copy another program has open. */
const busy = vi.hoisted(() => ({ file: "", on: "" as "" | "read" | "write" }));

vi.mock("../src/core/durableFile.ts", async (original) => {
  const real = await original<typeof DurableFile>();
  return {
    ...real,
    writeFileDurably: (file: string, ...rest: [Buffer]) =>
      busy.on === "write" && file.endsWith(busy.file)
        ? Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" }))
        : real.writeFileDurably(file, ...rest),
  };
});
vi.mock("../src/core/noFollowOpen.ts", async (original) => {
  const real = await original<typeof NoFollowOpen>();
  return {
    ...real,
    openNoFollow: (file: string, ...rest: [number]) =>
      busy.on === "read" && file.endsWith(busy.file)
        ? Promise.reject(Object.assign(new Error("EBUSY"), { code: "EBUSY" }))
        : real.openNoFollow(file, ...rest),
  };
});

/** Has another program keep `file` open on this Windows, and returns how it lets go of it. */
async function heldOpen(file: string, shared: "None" | "Read"): Promise<() => Promise<void>> {
  const script =
    `$f = [IO.File]::Open($env:HELD_FILE, "Open", "Read", "${shared}"); ` +
    `[Console]::Out.WriteLine("held"); [void][Console]::In.ReadLine(); $f.Close()`;
  const holder = spawn(
    windowsSystemProgram("powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { env: { ...process.env, HELD_FILE: file }, stdio: ["pipe", "pipe", "inherit"] },
  );
  const ended = once(holder, "exit");
  cleanups.push(() => holder.kill());
  const [told] = (await Promise.race([once(holder.stdout, "data"), ended])) as [unknown];
  if (!String(told).includes("held")) throw new Error(`Nothing holds ${file}: ${String(told)}`);
  return async () => {
    holder.stdin.end("\n");
    await ended;
  };
}

const embedder = {
  embed: (texts: string[]) => Promise.resolve(texts.map(() => Float32Array.from([1, 0]))),
} as unknown as Embedder;

const cleanups: (() => unknown)[] = [];
let warned: string[] = [];

beforeEach(() => {
  warned = [];
  vi.spyOn(console, "warn").mockImplementation((...told) => void warned.push(told.join(" ")));
});

afterEach(async () => {
  Object.assign(busy, { file: "", on: "" });
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Rig {
  readonly dir: string;
  readonly enc: EncryptedStore;
  readonly key: Buffer;
  db: HerStore;
  memory: MemoryStore;
}

async function open(rig: Pick<Rig, "dir" | "enc" | "key">): Promise<Rig> {
  const db = new HerStore(join(rig.dir, "her.db"), { encryptedStore: rig.enc });
  cleanups.push(() => db.close());
  const memory = new MemoryStore(join(rig.dir, "memory.json"), db, { encryptedStore: rig.enc });
  await memory.load();
  return { ...rig, db, memory };
}

async function newRig(): Promise<Rig> {
  const dir = await mkdtemp(join(tmpdir(), "copies-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const key = randomBytes(32);
  return open({ dir, key, enc: new EncryptedStore({ dataDir: dir, key }) });
}

/** What a restore does: keeps what there is, and goes on with the notes `then` leaves. */
async function restore(rig: Rig, folder = FOLDER): Promise<void> {
  rig.db.close();
  const root = join(rig.dir, "pre-restore-backups");
  await mkdir(join(root, folder), { recursive: true });
  ensureLocalCopyKey(rig.enc);
  const sealer = localCopySealer(rig.enc, "pre-restore-backups", root);
  for (const name of ["her.db", "memory.enc", MEMORY_OS_SEALED_FILE]) {
    if (!existsSync(join(rig.dir, name))) continue;
    const bytes = readFileSync(join(rig.dir, name));
    await writeSealedPreRestoreCopy(sealer, join(root, folder), name, bytes);
  }
  Object.assign(rig, await open(rig));
}

const fact = async (memory: MemoryStore, text: string): Promise<Memory> =>
  (await memory.save({ kind: "fact", text })).memory;

async function copyOf(rig: Rig, name: string, folder = FOLDER): Promise<Buffer> {
  const copy = (await preRestoreCopies(rig.dir)).find(
    (one) => one.name === name && basename(one.folder) === folder,
  );
  if (!copy) throw new Error(`There is no copy of ${name}.`);
  const opened = await openPreRestoreCopy(rig.enc, copy);
  if (!opened) throw new Error(`The copy of ${name} does not open.`);
  return opened.contents;
}

interface Copied {
  readonly notes: Memory[];
  readonly edges: { factId: string | null }[];
  /** The notes her database there has rows of. */
  readonly rows: Record<string, string[]>;
}

async function copied(rig: Rig, folder = FOLDER): Promise<Copied> {
  const file = JSON.parse((await copyOf(rig, "memory.enc", folder)).toString("utf8")) as {
    memories: Memory[];
    edges?: { factId: string | null }[];
  };
  const db = databaseFromBytes(await copyOf(rig, "her.db", folder));
  try {
    const rows: Record<string, string[]> = {};
    for (const table of ["memory_facts", "memory_words", "memory_trigrams"]) {
      const ids = db.prepare(`SELECT id FROM ${table} ORDER BY id`).all() as { id: string }[];
      rows[table] = [...new Set(ids.map(({ id }) => id))];
    }
    expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    return { notes: file.memories, edges: file.edges ?? [], rows };
  } finally {
    db.close();
  }
}

const textsIn = async (rig: Rig, folder = FOLDER): Promise<string[]> =>
  (await copied(rig, folder)).notes.map((note) => note.text);

const leftFile = (rig: Rig): string => join(rig.dir, "pre-restore-backups", FORGET_IN_COPIES_FILE);

describe("a forgotten note and the copies from before a restore", () => {
  it("goes from her notes and her database there, and everything else stays", async () => {
    const rig = await newRig();
    const goes = await fact(rig.memory, "He is allergic to peanuts");
    const stays = await fact(rig.memory, "His sister is called Clara");
    await rig.memory.addGraphEdge({
      sourceEntity: "owner",
      relation: "allergic_to",
      targetEntity: "peanuts",
      factId: goes.id,
    });
    await rig.memory.addGraphEdge({
      sourceEntity: "owner",
      relation: "sister",
      targetEntity: "Clara",
      factId: stays.id,
    });
    const archive = new ConversationArchive(join(rig.dir, "archive.jsonl"), embedder, 500, rig.db);
    await archive.load();
    await archive.add({
      at: "2026-01-02T03:04:05.000Z",
      said: "Hello",
      reply: "Hi.",
      outside: false,
    });
    await archive.flush();
    await restore(rig);
    const before = await copied(rig);
    expect(before.rows["memory_facts"]).toEqual([goes.id, stays.id].sort());
    expect(before.rows["memory_words"]).toEqual([goes.id, stays.id].sort());
    expect(before.edges.map((edge) => edge.factId).sort()).toEqual([goes.id, stays.id].sort());

    expect(await rig.memory.forget(goes.id)).toBe(true);

    const after = await copied(rig);
    expect(after.notes).toEqual(before.notes.filter((note) => note.id === stays.id));
    expect(after.edges.map((edge) => edge.factId)).toEqual([stays.id]);
    for (const [table, ids] of Object.entries(before.rows)) {
      expect(after.rows[table]).toEqual(ids.filter((id) => id === stays.id));
    }
    const db = databaseFromBytes(await copyOf(rig, "her.db"));
    expect(db.prepare("SELECT count(*) AS n FROM turns").get()).toEqual({ n: 1 });
    db.close();
    expect(existsSync(leftFile(rig))).toBe(false);
    expect(warned).toEqual([]);
  });

  it("writes nothing readable, and the notes there still load as hers", async () => {
    const rig = await newRig();
    const goes = await fact(rig.memory, "He is allergic to peanuts");
    await fact(rig.memory, "His sister is called Clara");
    await restore(rig);
    await rig.memory.forget(goes.id);

    const folder = join(rig.dir, "pre-restore-backups", FOLDER);
    expect(readdirSync(folder).sort()).toEqual(["her.db.copy.enc", "memory.enc.copy.enc"]);
    for (const name of readdirSync(folder)) {
      const text = readFileSync(join(folder, name), "utf8");
      expect(text).not.toMatch(/Clara|peanuts|SQLite/);
      expect(JSON.parse(text)).toHaveProperty("ciphertext");
    }
    // Put back in place of hers, both files are her notes as they were, without that one.
    rig.db.close();
    const inside = await rig.enc.seal(await copyOf(rig, "memory.enc"), "memory.enc");
    writeFileSync(join(rig.dir, "memory.enc"), JSON.stringify(inside));
    writeFileSync(join(rig.dir, "her.db"), await copyOf(rig, "her.db"));
    const back = await open(rig);
    expect(back.memory.all().map((note) => note.text)).toEqual(["His sister is called Clara"]);
    const rows = back.db.all<{ id: string }>("SELECT id FROM memory_facts");
    expect(rows).toHaveLength(1);
  });

  it("goes from the copies of every restore, also under another id", async () => {
    const rig = await newRig();
    const older = await fact(rig.memory, "He is allergic to peanuts");
    await fact(rig.memory, "His sister is called Clara");
    await restore(rig);
    await rig.memory.forgetIds([older.id], { byHerself: true });
    const again = await fact(rig.memory, "He is allergic to  Peanuts");
    expect(again.id).not.toBe(older.id);
    const second = `r-${"b".repeat(32)}`;
    await restore(rig, second);

    await rig.memory.forget(again.id);

    for (const folder of [FOLDER, second]) {
      expect(await textsIn(rig, folder)).toEqual(["His sister is called Clara"]);
      expect((await copied(rig, folder)).rows["memory_facts"]).toHaveLength(1);
    }
  });

  it("keeps a note there that only shares its title", async () => {
    const rig = await newRig();
    const kept = await fact(rig.memory, "Garden");
    const topic = await rig.memory.save({ kind: "topic", text: "Garden", points: ["Plums"] });
    expect(topic.memory.id).not.toBe(kept.id);
    await restore(rig);
    await rig.memory.forget(topic.memory.id);
    expect((await copied(rig)).notes.map((note) => note.id)).toEqual([kept.id]);
  });

  it("leaves the copies alone when she tidies up by herself", async () => {
    const rig = await newRig();
    const one = await fact(rig.memory, "He is allergic to peanuts");
    const two = await fact(rig.memory, "His sister is called Clara");
    await restore(rig);
    const file = join(rig.dir, "pre-restore-backups", FOLDER, "memory.enc.copy.enc");
    const before = readFileSync(file, "utf8");
    await rig.memory.forget(one.id, { byHerself: true });
    await rig.memory.forgetIds([two.id], { byHerself: true });
    expect(rig.memory.all()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("does not touch a copy that has nothing of the note", async () => {
    const rig = await newRig();
    await fact(rig.memory, "His sister is called Clara");
    await restore(rig);
    const folder = join(rig.dir, "pre-restore-backups", FOLDER);
    const bytes = (): string[] =>
      readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8"));
    const before = bytes();
    const later = await fact(rig.memory, "He is allergic to peanuts");
    await rig.memory.forget(later.id);
    expect(bytes()).toEqual(before);
    expect(existsSync(leftFile(rig))).toBe(false);
  });

  it("takes the older version of a corrected note along", async () => {
    const rig = await newRig();
    const berlin = await fact(rig.memory, "He lives in Berlin");
    const munich = await fact(rig.memory, "He lives in Munich");
    await rig.memory.invalidateFact(berlin.id, {
      setAside: { by: "conversation", how: "replaced_by_owner", causeId: munich.id },
    });
    await restore(rig);
    expect(await textsIn(rig)).toHaveLength(2);
    await rig.memory.forget(munich.id);
    expect(await textsIn(rig)).toEqual([]);
  });

  it.each(["read", "write"] as const)(
    "goes at the next start when the copy was busy (%s)",
    async (on) => {
      const rig = await newRig();
      const goes = await fact(rig.memory, "He is allergic to peanuts");
      await fact(rig.memory, "His sister is called Clara");
      await restore(rig);
      Object.assign(busy, { file: "memory.enc.copy.enc", on });

      expect(await rig.memory.forget(goes.id)).toBe(true);

      Object.assign(busy, { file: "", on: "" });
      expect(rig.memory.all().map((note) => note.text)).toEqual(["His sister is called Clara"]);
      expect(await textsIn(rig)).toContain("He is allergic to peanuts");
      expect(warned.join()).toContain("is not out of every older copy yet");
      const left = join("pre-restore-backups", FORGET_IN_COPIES_FILE).replaceAll("\\", "/");
      const options = { dataKeys: [rig.key] };
      expect(await judgeFile(rig.dir, left, readFileSync(leftFile(rig)), options)).toEqual([]);

      rig.db.close();
      const next = await open(rig);
      await next.memory.finishForgetting();
      expect(await textsIn(next)).toEqual(["His sister is called Clara"]);
      expect((await copied(next)).rows["memory_facts"]).toHaveLength(1);
      expect(existsSync(leftFile(next))).toBe(false);
    },
  );

  // The two above only pretend. Here Windows itself refuses to read the file, or to replace it.
  it.runIf(process.platform === "win32").each([
    ["memory.enc", "None"],
    ["memory.enc", "Read"],
    ["her.db", "None"],
    ["her.db", "Read"],
  ] as const)(
    "goes once another program lets go of the copy of %s (sharing: %s)",
    async (name, shared) => {
      const rig = await newRig();
      const goes = await fact(rig.memory, "He is allergic to peanuts");
      const stays = await fact(rig.memory, "His sister is called Clara");
      await restore(rig);
      const letGo = await heldOpen(
        join(rig.dir, "pre-restore-backups", FOLDER, `${name}.copy.enc`),
        shared,
      );

      expect(await rig.memory.forget(goes.id)).toBe(true);

      expect(rig.memory.all().map((note) => note.id)).toEqual([stays.id]);
      expect(warned.join()).toContain("is not out of every older copy yet");
      expect(existsSync(leftFile(rig))).toBe(true);
      await letGo();
      const held = await copied(rig);
      expect(name === "her.db" ? held.rows["memory_facts"] : held.notes).toHaveLength(2);

      rig.db.close();
      const next = await open(rig);
      await next.memory.finishForgetting();
      expect(await textsIn(next)).toEqual(["His sister is called Clara"]);
      expect((await copied(next)).rows["memory_facts"]).toEqual([stays.id]);
      expect(existsSync(leftFile(next))).toBe(false);
    },
    testLimit(60_000),
  );

  it("goes with the next forget when the copy was busy, and only once", async () => {
    const rig = await newRig();
    const one = await fact(rig.memory, "He is allergic to peanuts");
    const two = await fact(rig.memory, "His sister is called Clara");
    await fact(rig.memory, "He plays the cello");
    await restore(rig);
    Object.assign(busy, { file: "her.db.copy.enc", on: "write" });
    await rig.memory.forget(one.id);
    Object.assign(busy, { file: "", on: "" });
    await rig.memory.forget(two.id);
    const after = await copied(rig);
    expect(after.notes.map((note) => note.text)).toEqual(["He plays the cello"]);
    expect(after.rows["memory_facts"]).toEqual([after.notes[0]?.id]);
    expect(existsSync(leftFile(rig))).toBe(false);
  });

  it("finds it under another id again after her database there was busy", async () => {
    const rig = await newRig();
    const older = await fact(rig.memory, "He is allergic to peanuts");
    await restore(rig);
    await rig.memory.forgetIds([older.id], { byHerself: true });
    const again = await fact(rig.memory, "He is allergic to peanuts");
    Object.assign(busy, { file: "her.db.copy.enc", on: "write" });
    await rig.memory.forget(again.id);
    Object.assign(busy, { file: "", on: "" });
    expect((await copied(rig)).rows["memory_facts"]).toEqual([older.id]);
    await rig.memory.finishForgetting();
    expect(await copied(rig)).toMatchObject({ notes: [], rows: { memory_facts: [] } });
  });

  it("does not bring a copy back that was deleted meanwhile", async () => {
    const rig = await newRig();
    await fact(rig.memory, "He is allergic to peanuts");
    await restore(rig);
    const copies = await preRestoreCopies(rig.dir);
    for (const copy of copies) {
      const opened = await openPreRestoreCopy(rig.enc, copy);
      if (!opened) throw new Error("It does not open.");
      await rm(copy.file);
      await rewritePreRestoreCopy(rig.enc, copy, opened);
    }
    expect(await preRestoreCopies(rig.dir)).toEqual([]);
  });

  it("is finished at the next start when she ended half way", async () => {
    const rig = await newRig();
    const goes = await fact(rig.memory, "He is allergic to peanuts");
    await restore(rig);
    // Saved, and then the program was gone.
    const { MemoryStore: Store } = await import("../src/core/memory.ts");
    const finish = vi
      .spyOn(Store.prototype as unknown as { purgeBackups(): Promise<void> }, "purgeBackups")
      .mockResolvedValue(undefined);
    await rig.memory.forget(goes.id);
    finish.mockRestore();
    expect(await textsIn(rig)).toEqual(["He is allergic to peanuts"]);
    rig.db.close();
    const next = await open(rig);
    await next.memory.finishForgetting();
    expect(await textsIn(next)).toEqual([]);
  });

  describe("when she ended before her own notes were saved without it", () => {
    const own = ({ memory }: Rig): string[] => memory.allHistory().map((note) => note.text);
    async function endedInTheMiddle(): Promise<Rig> {
      const rig = await newRig();
      const older = await fact(rig.memory, "He is allergic to nuts");
      await rig.memory.update(older.id, "He is allergic to peanuts", { ownerConfirmed: true });
      await fact(rig.memory, "His sister is called Clara");
      await restore(rig);
      const save = vi.spyOn(rig.enc, "writeEncrypted").mockRejectedValue(new Error("ended"));
      const { id } = rig.memory.all().find((note) => note.text.includes("peanuts")) ?? older;
      await expect(rig.memory.forget(id)).rejects.toThrow("ended");
      save.mockRestore();
      rig.db.close();
      return rig;
    }

    it("is gone from both after the next start, and stays gone", async () => {
      let next = await open(await endedInTheMiddle());
      expect(own(next)).toContain("He is allergic to peanuts");
      await next.memory.finishForgetting();
      for (const texts of [own(next), await textsIn(next)]) {
        expect(texts).toEqual(["His sister is called Clara"]);
      }
      expect((await copied(next)).rows["memory_facts"]).toHaveLength(1);
      expect(existsSync(leftFile(next))).toBe(false);
      next.db.close();
      next = await open(next);
      expect(own(next)).toEqual(["His sister is called Clara"]);
    });

    it("stays with her when he put a backup with it back meanwhile", async () => {
      const rig = await endedInTheMiddle();
      await rig.enc.writeEncrypted("memory.enc", await rig.enc.readEncrypted("memory.enc"));
      const next = await open(rig);
      await next.memory.finishForgetting();
      expect(own(next)).toContain("He is allergic to peanuts");
      expect(await textsIn(next)).toEqual(["His sister is called Clara"]);
      expect(existsSync(leftFile(next))).toBe(false);
    });

    it("is tried again at the start after that while her notes can't be saved", async () => {
      const rig = await endedInTheMiddle();
      let next = await open(rig);
      const save = vi.spyOn(rig.enc, "writeEncrypted").mockRejectedValue(new Error("EBUSY"));
      await next.memory.finishForgetting();
      save.mockRestore();
      expect(warned.join()).toContain("a note he had her forget can't be taken out yet");
      expect(existsSync(leftFile(next))).toBe(true);
      next.db.close();
      next = await open(rig);
      await next.memory.finishForgetting();
      expect(own(next)).toEqual(["His sister is called Clara"]);
      expect(await textsIn(next)).toEqual(["His sister is called Clara"]);
    });
  });

  it("forgets her own note although a copy is damaged, and says so once", async () => {
    const rig = await newRig();
    const one = await fact(rig.memory, "He is allergic to peanuts");
    const two = await fact(rig.memory, "His sister is called Clara");
    await restore(rig);
    const file = join(rig.dir, "pre-restore-backups", FOLDER, "memory.enc.copy.enc");
    writeFileSync(file, "{}");
    await rig.memory.forget(one.id);
    await rig.memory.forget(two.id);
    expect(rig.memory.all()).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe("{}");
    expect(warned.filter((told) => told.includes("could not be looked into"))).toHaveLength(1);
    expect((await copied({ ...rig }).catch(() => null)) ?? "damaged").toBe("damaged");
    const db = databaseFromBytes(await copyOf(rig, "her.db"));
    expect(db.prepare("SELECT count(*) AS n FROM memory_facts").get()).toEqual({ n: 0 });
    db.close();
    expect(existsSync(leftFile(rig))).toBe(false);
  });

  it("goes when the message it was made of is forgotten, and what it replaced comes back", async () => {
    const rig = await newRig();
    const berlin = await fact(rig.memory, "He lives in Berlin");
    await new Promise((resume) => setTimeout(resume, 5));
    const since = new Date().toISOString();
    const munich = await fact(rig.memory, "He lives in Munich");
    await rig.memory.invalidateFact(berlin.id, {
      setAside: { by: "conversation", how: "replaced_by_owner", causeId: munich.id },
    });
    await restore(rig);
    await rig.memory.forgetCreatedSince(since);
    const { notes } = await copied(rig);
    expect(notes.map((note) => note.text)).toEqual(["He lives in Berlin"]);
    expect(notes[0]).toEqual(rig.memory.all()[0]);
  });

  it("keeps nothing back when there never was a restore", async () => {
    const rig = await newRig();
    const goes = await fact(rig.memory, "He is allergic to peanuts");
    await rig.memory.forget(goes.id);
    expect(readdirSync(rig.dir).filter((name) => /restore|snapshot|copies/.test(name))).toEqual([]);
  });
});

describe("her layered memory in the copies", () => {
  /** Her notes mirrored there, and a brief of them as a dream writes it. */
  async function mirrored(rig: Rig, quoted: readonly Memory[], ids = quoted.map(({ id }) => id)) {
    const memoryOs = new MemoryOsStore({ encryptedStore: rig.enc });
    await memoryOs.syncFromMemoryStore(rig.memory);
    const brief = quoted.map((note) => `- (fact) ${note.text} [OWNER:told]`).join("\n");
    await memoryOs.upsertPrecomputedCoreBrief(brief, undefined, ids);
  }
  const memoryOsIn = async (rig: Rig, folder = FOLDER): Promise<MemoryOsState> =>
    JSON.parse(
      (await copyOf(rig, MEMORY_OS_SEALED_FILE, folder)).toString("utf8"),
    ) as MemoryOsState;

  it("loses a forgotten note and the brief that tells it, and nothing else", async () => {
    const rig = await newRig();
    const goes = await fact(rig.memory, "He is allergic to peanuts");
    const stays = await fact(rig.memory, "His sister is called Clara");
    const skill = (await rig.memory.save({ kind: "skill", text: "Bake without peanuts" })).memory;
    await mirrored(rig, [stays, goes]);
    await restore(rig);
    const before = await memoryOsIn(rig);
    expect(before.episodicEvents).toHaveLength(2);
    expect(JSON.stringify(before.coreWorking)).toContain("allergic to peanuts");

    await rig.memory.forget(goes.id);
    const after = await memoryOsIn(rig);
    expect(after.episodicEvents).toEqual(
      before.episodicEvents.filter(({ id }) => id === `mem-${stays.id}`),
    );
    expect(after.coreWorking.facts).toEqual([]);
    expect(after.proceduralSkills).toEqual(before.proceduralSkills);

    await rig.memory.forget(skill.id);
    expect(JSON.stringify(await memoryOsIn(rig))).not.toContain("peanuts");
    expect(existsSync(leftFile(rig))).toBe(false);
    expect(warned).toEqual([]);
  });

  it("loses it under another id, and a brief that does not say what it is made of", async () => {
    const rig = await newRig();
    const older = await fact(rig.memory, "He is allergic to peanuts");
    const stays = await fact(rig.memory, "His sister is called Clara");
    await mirrored(rig, [older], []);
    await restore(rig);
    await rig.memory.forget(older.id);
    const again = await fact(rig.memory, "He is allergic to peanuts");
    await mirrored(rig, [stays]);
    const folder = `r-${"b".repeat(32)}`;
    await restore(rig, folder);
    expect(JSON.stringify(await memoryOsIn(rig))).not.toContain("peanuts");
    const { coreWorking } = await memoryOsIn(rig, folder);

    await rig.memory.forget(again.id);
    const after = await memoryOsIn(rig, folder);
    expect(after.episodicEvents.map(({ id }) => id)).toEqual([`mem-${stays.id}`]);
    // Made of a note she still has.
    expect(after.coreWorking).toEqual(coreWorking);
  });

  it("is not written again for a note it does not have", async () => {
    const rig = await newRig();
    await mirrored(rig, [await fact(rig.memory, "His sister is called Clara")]);
    await restore(rig);
    const file = join(
      ...[rig.dir, "pre-restore-backups", FOLDER, `${MEMORY_OS_SEALED_FILE}.copy.enc`],
    );
    const bytes = readFileSync(file, "utf8");
    await rig.memory.forget((await fact(rig.memory, "He plays the cello")).id);
    expect(readFileSync(file, "utf8")).toBe(bytes);
  });

  it("is left as it is and said once when it does not open, and the rest still goes", async () => {
    const rig = await newRig();
    const goes = await fact(rig.memory, "He is allergic to peanuts");
    const next = await fact(rig.memory, "He plays the cello");
    await mirrored(rig, [goes]);
    writeFileSync(
      join(rig.dir, MEMORY_OS_SEALED_FILE),
      JSON.stringify(rig.enc.seal('{"schemaVersion":9}', MEMORY_OS_SEALED_FILE)),
    );
    await restore(rig);
    await rig.memory.forget(goes.id);
    await rig.memory.forget(next.id);
    expect(await textsIn(rig)).toEqual([]);
    expect(warned.filter((text) => text.includes(MEMORY_OS_SEALED_FILE))).toHaveLength(1);
    expect(existsSync(leftFile(rig))).toBe(false);
  });
});

describe("her journal of what she learned while dreaming", () => {
  it("loses the words of a forgotten note, here and in the copies", async () => {
    const rig = await newRig();
    const goes = await fact(rig.memory, "He is allergic to peanuts");
    const stays = await fact(rig.memory, "His sister is called Clara");
    const journal = new DreamingJournal(rig.db);
    const told = (note: Memory, value: string) =>
      journal.record({
        kind: "triple_backfill",
        summary: `Backfilled (owner, thing, ${value})`,
        memoryId: note.id,
        subject: "owner",
        field: "thing",
        value,
        fingerprint: `triple:owner::thing::${value}`,
      });
    const gone = told(goes, "peanuts");
    const kept = told(stays, "Clara");
    await restore(rig);
    await rig.memory.forget(goes.id);

    const now = new DreamingJournal(rig.db);
    expect(JSON.stringify(now.get(gone.id))).not.toContain("peanuts");
    expect(now.get(gone.id)).toMatchObject({ status: "forgotten", forgettable: false });
    expect(now.get(kept.id)).toEqual(kept);

    const db = databaseFromBytes(await copyOf(rig, "her.db"));
    expect(db.prepare("SELECT id FROM dreaming_journal").all()).toEqual([{ id: kept.id }]);
    db.close();
  });

  it("loses what an older version left there, and nothing of a note she has", async () => {
    const rig = await newRig();
    const stays = await fact(rig.memory, "His sister is called Clara");
    const journal = new DreamingJournal(rig.db);
    const told = (memoryId: string | null, value: string) =>
      journal.record({ kind: "triple_backfill", summary: `Backfilled ${value}`, memoryId, value });
    const left = told("long-gone", "peanuts");
    const kept = told(stays.id, "Clara");
    const other = told(null, "a loop");
    await rig.memory.purgeExpiredSetAside();
    expect(JSON.stringify(journal.get(left.id))).not.toContain("peanuts");
    expect(journal.get(left.id)?.status).toBe("forgotten");
    expect(journal.get(kept.id)).toEqual(kept);
    expect(journal.get(other.id)).toEqual(other);
  });
});

describe("erasing a word from the copies of a restore", () => {
  const clara = () => {
    const erased = erasedHolding(["Clara"]);
    if (!erased) throw new Error("There is nothing to erase.");
    return erased;
  };

  it("deletes a copy of her real database, side files and all", async () => {
    const rig = await newRig();
    await fact(rig.memory, "His sister is called Clara");
    await restore(rig);
    const folder = join(rig.dir, "pre-restore-backups", FOLDER);
    const sealer = localCopySealer(rig.enc, "pre-restore-backups", join(folder, ".."));
    await writeSealedPreRestoreCopy(sealer, folder, "her.db-shm", Buffer.from("shm"));
    // A note about a restore that failed stands beside the folders.
    writeFileSync(join(folder, "..", "restore-mixed-warning.json"), "{}");
    const copies = olderCopies(rig.dir, () => rig.enc);
    expect((await copies.find(clara())).sort()).toEqual(["her.db.copy.enc", "memory.enc.copy.enc"]);
    expect(await copies.drop(clara())).toEqual({ dropped: 2 });
    expect(readdirSync(folder)).toEqual([]);
  });

  it("keeps a copy without it, and counts a damaged one", async () => {
    const rig = await newRig();
    await fact(rig.memory, "He plays the cello");
    await restore(rig);
    const copies = olderCopies(rig.dir, () => rig.enc);
    expect(await copies.drop(clara())).toEqual({ dropped: 0 });
    const folder = join(rig.dir, "pre-restore-backups", FOLDER);
    const sealer = localCopySealer(rig.enc, "pre-restore-backups", join(folder, ".."));
    const cut = (await copyOf(rig, "her.db")).subarray(0, 5_000);
    await writeSealedPreRestoreCopy(sealer, folder, "her.db", cut);
    expect(await copies.drop(clara())).toEqual({ dropped: 0, unopened: 1 });
    expect(await copies.drop(EVERYTHING)).toEqual({ dropped: 2 });
    expect(await fsp.readdir(folder)).toEqual([]);
  });
});

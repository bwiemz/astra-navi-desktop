import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  KEPT_PLACES,
  listed,
  PLACES_WITHOUT_WORDS,
  placeOf,
  REPORTED_PLACES,
  WORD_PLACES,
  type WordPlace,
} from "../src/shared/wordPlaces.ts";
import { HER_DB_COLUMNS, SEALED_FILES } from "./helpers/zpDataDir.ts";

/** Every place she keeps something, by the list it is on. */
const LISTS: Readonly<Record<string, readonly WordPlace[]>> = {
  "emptied, reported apart": Object.values(REPORTED_PLACES),
  "emptied place by place": Object.values(WORD_PLACES),
  "left alone and named": Object.values(KEPT_PLACES),
  "without words": PLACES_WITHOUT_WORDS.map(({ holds, ...place }) => ({ name: holds, ...place })),
};

const listsOf = (kind: "files" | "tables" | "databases", name: string): string[] =>
  Object.values(LISTS)
    .flat()
    .filter((place) => listed(place, kind, name))
    .map(({ name: place }) => place);

const sourceFiles = (folder: string): string[] =>
  readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith(".ts") ? [path] : [];
  });

const sources = (folder: string): string[] =>
  sourceFiles(folder).map((path) => readFileSync(path, "utf8"));

/** One name for each pattern of sealed names. */
const PATTERNED = [
  "workflow-0123456789abcdef",
  "fleet-0123456789abcdef",
  "traces-0000000001",
  "training-pairs-0000000001",
  "training-sft-0000000012",
  "pre-migration.memory.0123456789abcdef",
  "pre-migration.her-db.0123456789abcdef",
  "mission-artifact.m-012345.step-1-try-2.txt",
  "wasm-plugin-kv.0123456789abcdef0123456789abcdef",
  "mcp-tools.lock",
  "config-rejected",
];

// A closed segment of the record of her repairs.
const SEGMENTS_OF_KEPT_LOGS = ["repairs-0000000001"];

describe("the one list of the places words are kept in", () => {
  it("has every sealed file on exactly one list", () => {
    const names = [...SEALED_FILES.map(([name]) => name), ...PATTERNED, ...SEGMENTS_OF_KEPT_LOGS];
    for (const name of names) {
      expect(listsOf("files", name), `sealed file ${name}.enc`).toHaveLength(1);
    }
  });

  it("has every table of her.db on exactly one list", () => {
    for (const table of Object.keys(HER_DB_COLUMNS)) {
      expect(listsOf("tables", table), `table ${table}`).toHaveLength(1);
    }
  });

  // The two lists above are of what a test makes her write. This one is of what the source can.
  it("has every sealed file, table and database the source names", () => {
    const text = [...sources("src/core"), ...sources("src/daemon"), ...sources("src/main")].join(
      "\n",
    );
    const found = (pattern: RegExp): string[] => [
      ...new Set([...text.matchAll(pattern)].map(([, name]) => name ?? "")),
    ];
    const tables = found(/CREATE TABLE IF NOT EXISTS ([a-z_]+) \(/g);
    const inHerDb = tables.filter((table) => text.includes(`table: "${table}"`));
    expect(inHerDb.length).toBeGreaterThan(10);
    for (const table of inHerDb) expect(listsOf("tables", table), `table ${table}`).toHaveLength(1);

    const files = found(/"([a-z][a-z0-9-]+)\.enc"/g).filter((name) => !NOT_IN_HER_FOLDER.has(name));
    expect(files.length).toBeGreaterThan(20);
    for (const file of files) expect(listsOf("files", file), `${file}.enc`).toHaveLength(1);

    const databases = found(/"([a-z][a-z-]+\.db)"/g).filter((name) => name !== "her.db");
    expect(databases).toContain("procedural-skills.db");
    for (const name of databases.filter((other) => !NOT_HERS.has(other))) {
      expect(listsOf("databases", name), name).toHaveLength(1);
    }
  });

  // Beside what is sealed: the files she writes so that he can read them, wherever they are.
  it("has every readable file she writes on exactly one list", () => {
    const writers = ["src/core", "src/daemon", "src/main", "src/cli"]
      .flatMap((folder) => sourceFiles(folder))
      .filter((path) => /\b(?:write|append)OwnerOnlyFile\(/.test(readFileSync(path, "utf8")))
      .filter((path) => path !== join("src", "core", "exportFiles.ts"));
    expect(writers.sort()).toEqual(Object.keys(READABLE_FILES_OF).sort());
    for (const file of Object.values(READABLE_FILES_OF)) {
      const places = Object.values(LISTS)
        .flat()
        .filter(({ readable = [] }) => readable.includes(file));
      expect(places, file).toHaveLength(1);
    }
  });

  it("fails for a new store that is on no list", () => {
    expect(listsOf("files", "love-letters")).toEqual([]);
    expect(listsOf("tables", "love_letters")).toEqual([]);
    // A name is matched whole: a longer one is another store.
    expect(listsOf("files", "journal-of-dreams")).toEqual([]);
  });

  it("says of a file which place it is part of", () => {
    expect(placeOf(WORD_PLACES, "files", "open-loops")).toBe("unfinishedMatters");
    expect(placeOf(WORD_PLACES, "files", "traces-0000000003")).toBe("repliesRecord");
    expect(placeOf(REPORTED_PLACES, "tables", "turns")).toBe("conversation");
    expect(placeOf(WORD_PLACES, "files", "config")).toBeNull();
  });
});

/** What each module that writes a readable file by itself writes, by its place in his folder. */
const READABLE_FILES_OF: Readonly<Record<string, string>> = {
  [join("src", "core", "deckLog.ts")]: "deck-log.md",
  [join("src", "core", "research.ts")]: "reports",
};

/** The list inside a backup he made, and three names no version has written a file by. */
const NOT_IN_HER_FOLDER = new Set<string>([
  "manifest",
  "offline-queue",
  "proactive-tuning",
  "skill-compiler",
]);

/** Databases of other programs, named so that she keeps out of them. */
const NOT_HERS = new Set<string>(["credentials.db"]);

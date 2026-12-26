import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Memory } from "../src/core/memory.ts";
import type * as NoteStanding from "../src/core/memory/noteStanding.ts";
import type * as NoteSubject from "../src/core/memory/noteSubject.ts";
import { REPO_ROOT } from "./helpers/moduleGraph.ts";

/**
 * The note rules read whatever he pastes, and `remember` waits for them. So none of their patterns
 * and functions may cost more than the length of the text asks for, however often it repeats what
 * they look for.
 */
const MODULES = ["noteStanding", "noteSubject", "noteSuccession", "pastQuestion", "placeNames"];

type Exported = Record<string, unknown>;
const patterns = new Map<string, RegExp[]>();
const modules = new Map<string, Exported>();

const importNote = (name: string): Promise<Exported> =>
  import(`../src/core/memory/${name}.ts`) as Promise<Exported>;

/** The patterns written in a module, and those it builds while it loads. */
async function patternsOf(name: string): Promise<RegExp[]> {
  const found = new Map<string, RegExp>();
  const keep = (source: string, flags: string): void => {
    found.set(`/${source}/${flags}`, new Plain(source, flags));
  };
  const Plain = RegExp;
  const file = join(REPO_ROOT, "src/core/memory", `${name}.ts`);
  const visit = (node: ts.Node): void => {
    if (ts.isRegularExpressionLiteral(node)) {
      const end = node.text.lastIndexOf("/");
      keep(node.text.slice(1, end), node.text.slice(end + 1));
    }
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true));
  vi.resetModules();
  globalThis.RegExp = new Proxy(Plain, {
    construct(target, args: [string | RegExp, string?]) {
      const built = new target(...args);
      keep(built.source, built.flags);
      return built;
    },
  });
  try {
    modules.set(name, await importNote(name));
  } finally {
    globalThis.RegExp = Plain;
  }
  return [...found.values()];
}

/** What a sentence can repeat, beside the words of the pattern itself. */
const PHRASES = [
  "a", "a ", "A ", "é", "か", "的", "か。", "以前 ", "1 ", " ", "\n", "- ", "-", ", ", ". ", "! ", "'", "(", '"',
  "a, a and ", "a. ", "a's ", "(and A)", "not a, ", "not on Tuesday, ", "Captain's ", "A of ", "A and ",
  "with his wife ", "with his wife A, ", "with A and his son ", "in 2020, ", "on May 3 2020 ",
  "at the end of May ", "two weeks ago, ", "for a new job at A ", "because ", "and now works ",
  "just recently ", "now already ", "is now ", "lives in ", "moved to A ", "moved from A to ",
  "moved to a new ", "moved to a flat in ", "switched from A to B ", "replaced A with B ",
  "after a years in A, ", "good news: ", "was my old ", "did i ", "and before ", "the city i ",
]; // prettier-ignore
const LONG = 3_000;
const FRAMES: [string, string][] = [
  ["", ""],
  ["Captain moved to Berlin ", "!x"],
  ["Actually it's not on Tuesday ", " where did I live before Berlin?"],
];

/** In milliseconds: the least of some runs, for the machine may be busy with something else. */
const best = (run: () => void, times = 4): number => {
  let least = Infinity;
  for (let i = 0; i < times; i += 1) {
    const start = performance.now();
    run();
    least = Math.min(least, performance.now() - start);
  }
  return least;
};

/**
 * Null, or how a run over `phrase` grows faster than the text. The short steps come first: a
 * pattern that doubles its work with each repeat is caught there and never gets to hang.
 */
function growth(run: (text: string) => void, phrase: string, frames = FRAMES): string | null {
  for (const [before, after] of frames) {
    const cost = (repeats: number, times?: number): number => {
      const text = `${before}${phrase.repeat(repeats)}${after}`;
      return best(() => run(text), times);
    };
    for (const repeats of [10, 14, 18, 22, 26, 30]) {
      const once = cost(repeats, 1);
      if (once > 20 && cost(repeats) > 20) return `${repeats} x "${phrase}": ${once} ms`;
    }
    // Ten times the text may cost ten times as much, and with room for noise thirty times. Memory
    // being cleared can look like more, but not once again over a text five times as long.
    const first = cost(LONG, 1);
    if (first < 20) continue;
    const short = cost(LONG / 10, 8);
    if (first < 30 * short) continue;
    const long = cost(LONG);
    if (long < 20 || long < 30 * short) continue;
    if (long > 400 || cost(5 * LONG, 2) > 12 * long) {
      return `${LONG / 10} x "${phrase}": ${short} ms, ${LONG} x: ${long} ms`;
    }
  }
  return null;
}

const wordsIn = (pattern: RegExp): string[] => {
  const words = pattern.source.replace(/\\[a-zA-Z](?:\{[^}]*\})?/g, " ").match(/[a-zA-Z]{2,}/g);
  return [...new Set(words ?? [])].slice(0, 40);
};

const runPattern = (pattern: RegExp) => (text: string) => {
  pattern.lastIndex = 0;
  if (pattern.global) text.replace(pattern, "");
  else pattern.exec(text);
};

const noteOf = (id: string, text: string, month: number): Memory => ({
  id,
  kind: "fact",
  text,
  points: [],
  tags: [],
  createdAt: `2026-0${month}-01T00:00:00.000Z`,
  updatedAt: `2026-0${month}-01T00:00:00.000Z`,
  hits: 0,
});

beforeAll(async () => {
  for (const name of MODULES) patterns.set(name, await patternsOf(name));
}, 60_000);
afterAll(() => vi.resetModules());

describe("what the note rules cost over a text that repeats itself", () => {
  it("tells a pattern that costs more than the length asks for", () => {
    const doubling = /^(?:\s*,?\s*(?:now|with \w+(?:,?\s*and his \w+)?,?))*$/u;
    const squared = /^(.*?)(?:\s+just)*\s+moved/u;
    expect(growth(runPattern(doubling), "with A, ")).not.toBeNull();
    expect(growth(runPattern(squared), "just ")).not.toBeNull();
    expect(growth(runPattern(/\bmoved\b/), "just ")).toBeNull();
  }, 60_000);

  it.each(MODULES)(
    "every pattern of %s",
    (name) => {
      const found = patterns.get(name) ?? [];
      expect(found.length).toBeGreaterThan(0);
      const slow = found.flatMap((pattern) => {
        const phrases = [...PHRASES, ...wordsIn(pattern).map((word) => `${word} `)];
        for (const phrase of phrases) {
          const grown = growth(runPattern(pattern), phrase);
          if (grown !== null) return [`/${pattern.source}/${pattern.flags} over ${grown}`];
        }
        return [];
      });
      expect(slow).toEqual([]);
    },
    120_000,
  );

  it.each(MODULES)(
    "every exported function of %s",
    (name) => {
      const { readNewNote } = modules.get("noteStanding") as unknown as typeof NoteStanding;
      const { subjectOf } = modules.get("noteSubject") as unknown as typeof NoteSubject;
      const names = new Set(["captain"]);
      const his = readNewNote("Captain lives in Berlin", ["Captain"], "Actually not in Rome");
      const him = { him: true, role: "", name: "", of: "" };
      let last = readNewNote("", [], "");
      const newer = (text: string): NoteStanding.NewNote => {
        if (last.text !== text) last = readNewNote(text, ["Captain"], text);
        return last;
      };
      /** What a function is given for a text: as the older note, as the newer one, as his message. */
      const given: Record<string, (text: string) => unknown[][]> = {
        readNewNote: (text) => [
          [text, ["Captain"], text],
          ["Captain lives in Berlin", ["Captain"], text],
        ],
        ...Object.fromEntries(
          [
            "isAboutAnother",
            "hasEnded",
            "isSaidOfAnother",
            "standingOf",
            "saysWhatHeDenies",
            "isDeniedNote",
          ].map((standing) => [
            standing,
            (text: string) => [
              [text, his],
              ["Captain lives in Rome", newer(text)],
            ],
          ]),
        ),
        tellsWhatEnded: (text) => [[newer(text)]],
        groupsOf: (text) => [[text]],
        roleOf: (text) => [[text]],
        roleWords: () => [[]],
        rolesLike: (text) => [[text]],
        rolesAround: (text) => [[text]],
        subjectOf: (text) => [[text, names]],
        comparePeople: (text) => [[subjectOf(text, names).people[0] ?? him, him]],
        whoseNote: (text) => [
          [text, "Where do I live?", names],
          ["Captain lives in Rome", text, names],
        ],
        asksAboutUser: (text) => [[text, names]],
        describeNoteAge: (text) => [[{ saved: text, outdated: "home" }]],
        namesOfUser: (text) => [[[noteOf("a", text, 1)], text]],
        noteSuccession: (text) => {
          const notes = [
            noteOf("a", text, 1),
            noteOf("b", "Captain lives in Rome", 2),
            noteOf("c", text, 3),
            noteOf("d", "Captain moved from Rome to Berlin", 4),
          ];
          const order = new Map(notes.map(({ id }, index) => [id, index]));
          return [notes, notes.slice(0, 2)].map((shown) => [shown, notes, order, "Captain"]);
        },
        namesPast: (text) => [[text]],
        isHistoricalMemoryQuery: (text) => [[text]],
        asksOnAboutPast: (text) => [[text]],
        foldPlace: (text) => [[text]],
        placeKinds: (text) => [[text]],
      };
      const slow = Object.entries(modules.get(name) ?? {}).flatMap(([called, value]) => {
        if (typeof value !== "function") return [];
        const inputs = given[called];
        if (!inputs) return [`${called} is not covered here`];
        const run = (text: string): void => {
          for (const input of inputs(text)) (value as (...args: unknown[]) => unknown)(...input);
        };
        run("Captain lives in Rome.");
        for (const phrase of PHRASES) {
          const grown = growth(run, phrase, FRAMES.slice(0, 2));
          if (grown !== null) return [`${called} over ${grown}`];
        }
        return [];
      });
      expect(slow).toEqual([]);
    },
    120_000,
  );
});

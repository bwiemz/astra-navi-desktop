import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { buildTurnNotesHelper } from "../src/core/brain/brainPromptAssembly.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { extractImplicitCorrectionTriple } from "../src/core/learner.ts";
import { MemoryStore, type Memory } from "../src/core/memory.ts";
import { buildMemorySnapshot } from "../src/core/memory/recall.ts";
import { describeNoteAge, noteSuccession } from "../src/core/memory/noteSuccession.ts";
import { TOOLS } from "../src/core/permissions.ts";
import {
  describeRecalled,
  filterSupersededMemories,
  Recall,
  type Recalled,
} from "../src/core/recall.ts";
import { HerStore } from "../src/core/store.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-people-moving-"));
  tempDirs.push(dir);
  return dir;
}

const OLD_DAY = "2025-11-01";
const NEW_DAY = "2026-03-05";

function note(id: string, text: string, day: string, extra: Partial<Memory> = {}): Memory {
  const at = `${day}T00:00:00.000Z`;
  return {
    id,
    kind: "fact",
    text,
    points: [],
    tags: [],
    createdAt: at,
    updatedAt: at,
    hits: 0,
    ...extra,
  };
}

type Outcome = "hidden" | "marked out of date" | "both dated" | "left alone";

/** What the newer of two notes does to the older one. */
function outcome(
  older: string,
  newer: string,
  extra: { older?: Partial<Memory>; newer?: Partial<Memory>; userAddress?: string } = {},
): Outcome {
  const notes = [
    note("older", older, OLD_DAY, extra.older),
    note("newer", newer, NEW_DAY, extra.newer),
  ];
  const order = new Map([
    ["older", 0],
    ["newer", 1],
  ]);
  const { replacedBy, ages } = noteSuccession(notes, notes, order, extra.userAddress);
  if (replacedBy.has("older")) return "hidden";
  const age = ages.get("older");
  if (!age) return "left alone";
  if (age.outdated) return "marked out of date";
  expect(ages.get("newer")).toEqual({ saved: NEW_DAY });
  return "both dated";
}

describe("a home note and a newer note about a move", () => {
  it.each([
    ["Captain lives in Oslo.", "Captain moved to Berlin."],
    ["I live in Oslo.", "We moved to Berlin two weeks ago."],
    ["Captain lives in Oslo.", "Captain, Mia and the kids moved to Berlin."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin and works at Siemens."],
    ["Captain lives in Oslo.", "Captain moved from Oslo, Norway to Berlin, Germany."],
    ["Captain lives in Oslo.", "Captain moved to Berlin with his wife Mia last weekend."],
    ["Captain lives in Oslo.", "Owner moved to Berlin."],
    ["Captain lives in Oslo.", "Mia sold the flat and Captain moved to Berlin."],
    // Drammen is in no list: the sentence itself has to show that it is a place.
    ["Captain lives in Oslo.", "Captain moved from Oslo to Drammen."],
    // The same relative under another word.
    ["Captain's mother lives in Leeds.", "Captain's mum moved to York."],
    ["Captain's sister Anna lives in Paris.", "Captain's sister Anna moved to Dublin."],
  ])("hides the old home when the same person moved: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("hidden");
  });

  it.each([
    ["Captain lives in Oslo.", "Captain's friend Jo moved to Lisbon."],
    ["Captain lives in Oslo.", "His parents moved to Spain."],
    ["Captain's sister Anna lives in Paris.", "Captain moved to Berlin."],
    ["Captain's sister Anna lives in Paris.", "Captain's sister Mia moved to Dublin."],
    ["Captain's mother lives in Leeds.", "Jo's mother moved to York."],
    ["Captain lives in Oslo.", "The team standup moved to Friday."],
    ["Captain lives in Oslo.", "Captain's office moved to Berlin."],
    ["Captain lives in Oslo.", "Captain is thinking about moving to Berlin."],
    ["Captain lives in Berlin.", "Captain moved to Berlin in 2020."],
    ["Captain lives in Oslo.", "The owner moved to Berlin and rents the flat to Captain."],
  ])("leaves the note alone when someone or something else moved: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("left alone");
  });

  it.each([
    // Not for good, or long ago.
    ["Captain lives in Oslo.", "Captain moved to Berlin for three months."],
    ["Captain lives in Oslo.", "Captain moved to Paris in 2009."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin while his flat is being renovated."],
    // Perhaps the same home, or a second one.
    ["Captain lives in Oslo.", "Captain moved to Norway."],
    ["Captain lives in Oslo.", "Captain lives in Berlin."],
    ["Captain lives in Oslo.", "Captain moved to Berlin but kept his home in Oslo."],
    // Who moved is not plain.
    ["Captain lives in Oslo.", "He moved to Lisbon."],
    ["Captain lives in Oslo.", "Captain says Jo quit and moved to Lisbon."],
    ["Captain and Mia live in Oslo.", "Captain moved to Berlin."],
    ["Captain's parents live in Leeds.", "Captain's mum moved to York."],
    ["Captain's cousin lives in Leeds.", "Captain's cousin moved to York."],
    ["Captain lives in Oslo.", "Captain has a sister Anna, now living in Berlin."],
    // What someone else wrote, a game, or a move the note itself takes back.
    ["Captain lives in Oslo.", "Message from Jo: I moved to Berlin."],
    ["Captain lives in Oslo.", "In the game, Captain now lives in Berlin."],
    ["Captain lives in Oslo.", "Captain moved to Berlin. But it fell through."],
  ])("shows both with their dates when it is not certain: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("both dated");
  });

  it.each([
    ["Captain lives in Oslo and is allergic to nuts.", "Captain moved to Berlin."],
    ["Captain lives in Oslo with his wife Mia.", "Captain moved to Berlin."],
    ["Captain moved to Dubai.", "Captain moved to Berlin."],
    // In no list of places: "moved to" is read as a move, but the home is not left out.
    ["Captain lives in Oslo.", "Captain moved to Android last week."],
  ])("keeps what else a note says and marks its home as past: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("marked out of date");
  });

  it("knows the user by the name he goes by", () => {
    const move = ["Captain lives in Oslo.", "Marten moved to Berlin."] as const;
    expect(outcome(...move)).toBe("left alone");
    expect(outcome(...move, { userAddress: "Marten" })).toBe("hidden");
    expect(outcome("Marten lives in Oslo.", "Marten moved to Berlin.")).toBe("hidden");
    expect(outcome("Marten lives in Oslo.", "Marten's friend Jo moved to Berlin.")).toBe(
      "left alone",
    );
    const named = [
      note("name", "Captain's name is Marten.", OLD_DAY),
      note("home", "Captain lives in Oslo.", OLD_DAY),
      note("move", "Marten moved to Berlin.", NEW_DAY),
    ];
    const order = new Map(named.map((entry, index) => [entry.id, index]));
    expect([...noteSuccession(named, named, order).replacedBy]).toEqual([["home", "move"]]);
  });

  it("does not take his boss or friend for him because she calls him that", () => {
    const home = "Captain lives in Oslo.";
    for (const [userAddress, newer] of [
      ["Boss", "Captain's boss moved to Lisbon."],
      ["Boss", "The boss moved to Lisbon."],
      ["my friend", "Captain's friend moved to Lisbon."],
      ["Dad", "Captain's dad moved to Lisbon."],
      ["Skipper", "The skipper moved to Lisbon."],
    ] as const) {
      expect(outcome(home, newer, { userAddress }), newer).toBe("left alone");
    }
    expect(outcome(home, "Captain moved to Berlin.", { userAddress: "Boss" })).toBe("hidden");
    expect(outcome(home, "Skipper moved to Berlin.", { userAddress: "Skipper" })).toBe("hidden");
    expect(outcome(home, "Boss moved to Lisbon.", { userAddress: "Boss" })).toBe("left alone");
  });

  it("reads a note with a thousand homes in no more time than its length asks for", () => {
    const long = `Captain ${"lives in Oslo and ".repeat(5000)}`;
    const start = performance.now();
    expect(outcome(long, `${long}moved to Berlin`)).not.toBe("hidden");
    // Comparing every home with every other one took minutes here.
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("finds his own move among hundreds of others, and theirs", () => {
    const day = (index: number): string =>
      new Date(Date.UTC(2026, 0, 1) + index * 86_400_000).toISOString().slice(0, 10);
    const friends = Array.from({ length: 300 }, (_, index) => index);
    const notes = [
      note("home", "Captain lives in Oslo.", OLD_DAY),
      note("tool", "Captain uses VS Code.", OLD_DAY),
      ...friends.map((n) => note(`old${n}`, `Captain's friend Jo${n} lives in Oslo.`, OLD_DAY)),
      note("moved", "Captain moved to Berlin.", day(0)),
      note("switched", "Captain switched from VS Code to Zed.", day(1)),
      ...friends.map((n) => note(`new${n}`, `Captain's friend Jo${n} moved to Paris.`, day(n + 2))),
      ...friends.map((n) =>
        note(`app${n}`, `Captain switched from Tool${n} to Tool${n + 1}.`, day(n + 400)),
      ),
    ];
    const order = new Map(notes.map((entry, index) => [entry.id, index]));
    const { replacedBy } = noteSuccession(notes, notes, order);
    expect(replacedBy.get("home")).toBe("moved");
    expect(replacedBy.get("tool")).toBe("switched");
    for (const n of friends) expect(replacedBy.get(`old${n}`)).toBe(`new${n}`);
    expect(replacedBy.size).toBe(friends.length + 2);
  });

  it("compares ten thousand notes, a third of them moves, in a moment", () => {
    const texts = [
      (n: number) => `Captain's friend Person${n} moved to Berlin.`,
      (n: number) => `Captain's friend Person${n} lives in Paris.`,
      (n: number) => `Captain likes item number ${n} of the list.`,
    ];
    const notes = Array.from({ length: 10_000 }, (_, n) =>
      note(`n${n}`, texts[n % 3]?.(n) ?? "", NEW_DAY),
    );
    const order = new Map(notes.map((entry, index) => [entry.id, index]));
    const before = process.cpuUsage();
    noteSuccession(notes, notes, order);
    const { user, system } = process.cpuUsage(before);
    // Comparing each with every other one took twenty seconds and more; this takes about one.
    expect((user + system) / 1000).toBeLessThan(8000);
  }, 60_000);

  it("never hides a pinned note, a rule or another household member's home", () => {
    const [older, newer] = ["Captain lives in Oslo.", "Captain moved to Berlin."];
    expect(outcome(older, newer, { older: { pinned: true } })).toBe("marked out of date");
    expect(outcome(older, newer, { older: { householdMemberId: "mia" } })).toBe("left alone");
    expect(outcome(older, newer, { newer: { namespace: "mia" } })).toBe("left alone");
    // A guess waiting for his decision says nothing yet.
    expect(outcome(older, newer, { newer: { heldForReview: true } })).toBe("left alone");
    expect(outcome(older, newer, { newer: { provenanceClass: "outside_tainted" } })).toBe(
      "left alone",
    );
  });
});

describe("a newer note that something changed from one thing to another", () => {
  it.each([
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed."],
    [
      "Captain's main workstation runs Ubuntu 22.04.",
      "Captain switched the main workstation from Ubuntu to Arch.",
    ],
    ["Captain drives a Volvo.", "Captain replaced his Volvo with a Tesla."],
    ["Captain works at Acme.", "Captain moved from Acme to Globex."],
    ["Captain's bank is Chase.", "Captain switched banks from Chase to Ally."],
    ["Captain uses Chrome at work.", "Captain switched from Chrome to Firefox at work."],
  ])("hides what it changed: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("hidden");
  });

  it.each([
    ["Captain uses VS Code.", "Jo switched from VS Code to Zed."],
    ["Captain uses Slack.", "Captain's team switched from Slack to Teams."],
    ["Captain has choir on Monday.", "Captain changed the standup from Monday to Friday."],
    ["Captain's friend Bob lives in Paris.", "Captain changed his name from Bob to Rob."],
    ["Captain uses VS Code.", "Anna wrote: I switched from VS Code to Zed."],
  ])("leaves alone what belongs to someone or something else: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("left alone");
  });

  it.each([
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed in 2019."],
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed, then back."],
    ["Captain's friend Jo uses VS Code.", "Captain switched from VS Code to Zed."],
  ])("shows both with their dates when only a part may have changed: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("both dated");
  });

  it.each([
    ["Captain uses Chrome at work.", "Captain switched from Chrome to Firefox."],
    ["Captain works at Acme in the finance team.", "Captain changed jobs from Acme to Globex."],
  ])("marks a note that says more than what has ended: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("marked out of date");
  });

  it.each([
    [
      "Captain's laptop runs Ubuntu.",
      "Captain's friend Jo switched his laptop from Ubuntu to Fedora.",
    ],
    [
      "Captain keeps an Ubuntu rescue USB for the main workstation.",
      "Captain switched the main workstation from Ubuntu to Arch.",
    ],
    ["Captain drinks tea every morning before work.", "Captain never switched from tea to coffee."],
  ])("keeps a note that says more, or may be about another one: %s / %s", (older, newer) => {
    expect(["both dated", "left alone"]).toContain(outcome(older, newer));
  });
});

describe("what she is shown", () => {
  async function storeWith(
    notes: readonly [Memory["kind"], string, string][],
  ): Promise<MemoryStore> {
    const store = new MemoryStore(join(await tempDir(), "memory.json"));
    await store.load();
    for (const [kind, text, day] of notes) {
      const at = `${day}T00:00:00.000Z`;
      await store.save({ kind, text, createdAt: at, updatedAt: at });
    }
    return store;
  }

  it("keeps his home among her standing notes when a friend or a meeting moves", async () => {
    for (const other of [
      "Captain's friend Jo moved to Lisbon.",
      "The team standup moved to Friday.",
    ]) {
      const store = await storeWith([
        ["fact", "Captain lives in Oslo.", OLD_DAY],
        ["fact", other, NEW_DAY],
      ]);
      const shown = store.snapshot(4000);
      expect(shown).toContain("Captain lives in Oslo. [");
      expect(shown).toContain(other);
      expect(
        filterSupersededMemories(
          store.all().map((memory) => ({ memory })),
          store.all(),
          "where do I live?",
        ).map((hit) => hit.memory.text),
      ).toEqual(["Captain lives in Oslo.", other]);
    }
  });

  it("drops his old home from her standing notes when he moved, also across kinds", async () => {
    const store = await storeWith([
      ["profile", "Captain lives in Oslo.", OLD_DAY],
      ["fact", "Captain moved to Berlin.", NEW_DAY],
    ]);
    expect(store.snapshot(4000)).not.toContain("Oslo");
    expect(store.snapshot(4000)).toContain("Berlin");
  });

  it("knows that he moved when that note is not among the recent ones", async () => {
    const moved = "Captain moved to Berlin.";
    for (const old of [
      { kind: "profile" as const },
      { kind: "fact" as const, hits: 40 },
      { kind: "fact" as const, pinned: true },
    ]) {
      const notes = [
        note("old", "Captain lives in Oslo.", OLD_DAY, old),
        note("moved", moved, NEW_DAY),
        ...Array.from({ length: 14 }, (_, index) =>
          note(`later-${index}`, `Captain read book number ${index}.`, "2026-04-01"),
        ),
      ];
      const nowMs = Date.parse("2026-04-02T00:00:00.000Z");
      const shown = buildMemorySnapshot(notes, "", null, 6000, undefined, "Captain", { nowMs });
      if (old.kind === "fact" && old.pinned) {
        expect(shown).toContain("Oslo. (saved 2025-11-01, the home in it has changed since)");
      } else {
        expect(shown).not.toContain("Oslo");
        expect(shown).toContain(moved);
      }
      // Without that note there is nothing to mark.
      const before = notes.filter(({ id }) => id !== "moved");
      expect(
        buildMemorySnapshot(before, "", null, 6000, undefined, "Captain", { nowMs }),
      ).toContain("Captain lives in Oslo. [");
    }
  });

  it("keeps the newer note when there is only room for one", async () => {
    const store = await storeWith([
      ["profile", "Captain lives in Oslo.", OLD_DAY],
      ["fact", "Captain moved to Berlin.", NEW_DAY],
    ]);
    const shown = store.snapshot(100);
    expect(shown).toContain("Berlin");
    expect(shown).not.toContain("Oslo");
  });

  it("writes the dates beside two notes that may not agree", async () => {
    const store = await storeWith([
      ["profile", "Captain lives in Oslo.", OLD_DAY],
      ["profile", "Captain moved to Berlin for three months.", NEW_DAY],
    ]);
    const shown = store.snapshot(4000);
    expect(shown).toContain(`Captain lives in Oslo. (saved ${OLD_DAY}) [`);
    expect(shown).toContain(`Captain moved to Berlin for three months. (saved ${NEW_DAY}) [`);
  });

  it("brings the old home back for a question about the past, marked as past", async () => {
    const store = await storeWith([
      ["profile", "Captain lives in Oslo.", OLD_DAY],
      ["profile", "Captain moved to Berlin.", NEW_DAY],
    ]);
    const hits: Recalled[] = store.all().map((memory) => ({ memory, score: 1 }));
    const texts = (query: string): string[] =>
      filterSupersededMemories(hits, store.all(), query).map((hit) => hit.memory.text);
    expect(texts("Where do I live?")).toEqual(["Captain moved to Berlin."]);
    expect(texts("Run the tests before you commit the change please")).toEqual([
      "Captain moved to Berlin.",
    ]);
    const past = filterSupersededMemories(hits, store.all(), "Where did I live before Berlin?");
    expect(past).toHaveLength(2);
    expect(describeRecalled(past)).toContain(
      `Captain lives in Oslo. (saved ${OLD_DAY}, the home in it has changed since)`,
    );
  });

  it("describes a note's age in words", () => {
    expect(describeNoteAge({ saved: OLD_DAY })).toBe(`(saved ${OLD_DAY})`);
    expect(describeNoteAge({ saved: OLD_DAY, outdated: "change" })).toBe(
      `(saved ${OLD_DAY}, this has changed since)`,
    );
    expect(describeNoteAge({ saved: OLD_DAY, outdated: "home, it seems" })).toBe(
      `(saved ${OLD_DAY}, it seems the home in it has changed since)`,
    );
  });

  it("brings profile notes into a turn only for a question about his past", async () => {
    const store = await storeWith([
      ["profile", "Captain lives in Mexico City.", OLD_DAY],
      ["profile", "Captain moved to Dubai.", NEW_DAY],
      ["fact", "The parcel locker code is on the fridge.", NEW_DAY],
    ]);
    const all = store.all();
    const notesFor = async (text: string): Promise<string> => {
      const recall = {
        relevant: async (
          _query: string,
          options: { skipKinds: readonly string[]; limit: number },
        ) =>
          all
            .filter((memory) => !options.skipKinds.includes(memory.kind))
            .slice(0, options.limit)
            .map((memory) => ({ memory, score: 0.8 })),
      };
      const ctx = {
        deps: {
          recall,
          memory: { all: () => all },
          config: { value: { character: { userAddress: "Captain" }, memory: {} } },
          engine: {},
        },
        exclusionPolicy: null,
        saidBefore: undefined,
        notesGiven: new Set<string>(),
        text,
        options: {},
      } as unknown as Parameters<typeof buildTurnNotesHelper>[0];
      return (await buildTurnNotesHelper(ctx))?.text ?? "";
    };
    for (const request of [
      "Run the tests before you commit the change please",
      "Which restaurants are near where I live, I want to eat before the film?",
      "Rename the old folder to archive and open it",
    ]) {
      expect(await notesFor(request), request).not.toContain("Mexico City");
    }
    expect(await notesFor("Where did I live in 2023?")).toContain("Mexico City");
  });

  describe("when no search finds the note", () => {
    const NOTES: readonly [Memory["kind"], string, string][] = [
      ["profile", "Captain lives in Oslo.", OLD_DAY],
      ["profile", "Captain moved to Berlin.", NEW_DAY],
      ["fact", "Captain uses VS Code as his editor.", OLD_DAY],
      ["fact", "Captain switched his editor from VS Code to Zed.", NEW_DAY],
      ["fact", "Captain's sister Anna lives in Paris.", OLD_DAY],
      ["fact", "Captain's sister Anna moved to Dublin.", NEW_DAY],
      // Three who moved after he did, so the latest moves are none of his.
      ["fact", "Captain's friend Jo lives in Lisbon.", OLD_DAY],
      ["fact", "Captain's friend Jo moved to Madrid.", "2026-03-06"],
      ["fact", "Captain's parents live in Leeds.", OLD_DAY],
      ["fact", "Captain's parents moved to York.", "2026-03-07"],
    ];
    async function notesFor(
      text: string,
      options: { tainted?: boolean; leavesMachine?: boolean } = {},
      extra: { given?: readonly string[]; excluded?: string; saidBefore?: string } = {},
    ): Promise<string> {
      const store = await storeWith(NOTES);
      const all = store.all();
      const given = all
        .filter((memory) => extra.given?.includes(memory.text))
        .map((memory) => `${memory.id}@${memory.updatedAt}`);
      const ctx = {
        deps: {
          recall: { relevant: () => Promise.resolve([]) },
          memory: { all: () => all },
          config: { value: { character: { userAddress: "Captain" }, memory: {} } },
          engine: {},
        },
        exclusionPolicy: { isMemoryExcluded: ({ text: note }: Memory) => note === extra.excluded },
        saidBefore: extra.saidBefore,
        notesGiven: new Set(given),
        text,
        options,
      } as unknown as Parameters<typeof buildTurnNotesHelper>[0];
      return (await buildTurnNotesHelper(ctx))?.text ?? "";
    }

    it("still gives his old home to a request that needs it, marked as past", async () => {
      for (const request of [
        "What was my old address?",
        "I need my previous address for a tax form",
        "Can you look up my old address?",
      ]) {
        const notes = await notesFor(request);
        expect(notes, request).toContain(
          `Captain lives in Oslo. (saved ${OLD_DAY}, the home in it has changed since)`,
        );
        expect(notes, request).not.toContain("VS Code");
      }
      const editor = await notesFor("Which editor did I use before Zed?");
      expect(editor).toContain(
        `Captain uses VS Code as his editor. (saved ${OLD_DAY}, this has changed since)`,
      );
      expect(editor).not.toContain("Oslo");
    });

    it("puts the note about the person he names first", async () => {
      const notes = await notesFor("Where did Anna live before Dublin?");
      expect(notes).toContain("Captain's sister Anna lives in Paris.");
      expect(notes.indexOf("Paris")).toBeLessThan(`${notes}Oslo`.indexOf("Oslo"));
    });

    it("gives the past of the one he asks about", async () => {
      for (const [request, wanted] of [
        ["What was my old address?", "Oslo"],
        ["Where did I live before?", "Oslo"],
        ["Where was I based before?", "Oslo"],
        ["I need the address I had before moving", "Oslo"],
        ["Where did my parents live before?", "Leeds"],
        ["Where did Jo use to live?", "Lisbon"],
        ["Where did my sister live before?", "Paris"],
      ] as const) {
        const notes = await notesFor(request);
        const old = [...notes.matchAll(/Oslo|Leeds|Lisbon|Paris/g)].map(([place]) => place);
        expect(old[0], request).toBe(wanted);
        // At most his own beside it, and none of the others.
        expect(old.filter((place) => place !== wanted && place !== "Oslo")).toEqual([]);
        expect(notes, request).not.toContain("VS Code");
      }
    });

    it("reads a question that asks on together with the one before it", async () => {
      const home = "Where do I live?";
      for (const request of [
        "And before that?",
        "And before Berlin?",
        "What about before Berlin?",
        "Before that?",
        "And the one before that?",
        "What about earlier?",
        "And previously?",
      ]) {
        expect(await notesFor(request, {}, { saidBefore: home }), request).toContain("in Oslo.");
      }
      const ofAnna = await notesFor(
        "And before that?",
        {},
        { saidBefore: "Where is Anna's home?" },
      );
      expect(ofAnna).toMatch(/Paris[^]*/);
      expect(ofAnna).not.toMatch(/Leeds|Lisbon/);
      const editor = { saidBefore: "Which editor do I use?" };
      expect(await notesFor("And before that?", {}, editor)).toContain("uses VS Code");
      expect(await notesFor("And before that?", {}, editor)).not.toContain("Oslo");
      // What he said before counts only when he asks on about it.
      for (const request of ["And before lunch?", "What was the score?", "Did we win?"]) {
        expect(await notesFor(request, {}, { saidBefore: home }), request).not.toContain("Oslo");
      }
    });

    it("gives none for how things are now, or for a past none of them is about", async () => {
      for (const request of [
        "Where do I live?",
        "What's my address?",
        "Which editor do I use?",
        "Did we win?",
        "What was my first salary?",
      ]) {
        const notes = await notesFor(request);
        expect(notes, request).not.toMatch(/Oslo|Paris|uses VS Code/);
      }
    });

    it("never gives one that is excluded, was given already, or in a turn others can steer", async () => {
      const home = "Captain lives in Oslo.";
      const asked = "What was my old address?";
      expect(await notesFor(asked, {}, { excluded: home })).not.toContain("Oslo");
      expect(await notesFor(asked, {}, { given: [home] })).not.toContain("Oslo");
      expect(await notesFor(asked, { tainted: true })).not.toContain("Oslo");
      expect(await notesFor(asked, { leavesMachine: true })).not.toContain("Oslo");
    });
  });
});

/** Stand-in for the meaning model: texts are as close as the words they share. */
const wordEmbedder: Embedder = {
  embed: async (texts) =>
    texts.map((text) => {
      const vector = new Float32Array(64);
      for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
        let hash = 2166136261;
        for (const char of word) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
        const slot = Math.abs(hash) % 64;
        vector[slot] = (vector[slot] ?? 0) + 1;
      }
      const length = Math.hypot(...vector) || 1;
      return vector.map((value) => value / length);
    }),
};

/** What the memory tools need of the app in a turn where he said `said`. */
function toolHost(memory: MemoryStore, db: HerStore, dir: string, said: string): ToolHost {
  let steps = 0;
  return {
    memory,
    recall: new Recall(memory, wordEmbedder, db),
    policy: () => ({ workspace: dir, readOutsideText: false }),
    ownerWords: () => [said],
    turnOwnerText: () => said,
    turnEvidenceText: () => said,
    currentOwnerMessage: () => said,
    step: () => (steps += 1),
    ask: async () => ({ approved: true as const }),
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    log: () => undefined,
  } as unknown as ToolHost;
}

describe("the recall tool, after he moved", () => {
  it.each([
    ["I need my previous address for a tax form", "previous address", true],
    ["Tell the bank my former address", "address bank", true],
    ["And before that?", "before that", true],
    ["And before Berlin?", "home before Berlin", true],
    // Her search is a phrase, no sentence: one word of the past is enough in it.
    ["Wo habe ich früher gewohnt?", "Captain previous home", true],
    ["Wo habe ich früher gewohnt?", "Captain previous city", true],
    ["Wo habe ich früher gewohnt?", "Captain lived before Berlin", true],
    ["wasn't my home in Oslo before?", "Captain Oslo home", true],
    ["Where do I live?", "Captain home city", false],
    ["Run the tests before you commit", "Captain home", false],
    ["Where do I live?", "where Captain lives", false],
    ["Which address is on file?", "address", false],
  ])("for %s (searching %s) finds the old home: %s", async (said, query, found) => {
    const dir = await tempDir();
    const db = new HerStore(join(dir, "her.db"));
    try {
      const memory = new MemoryStore(join(dir, "memory.json"), db);
      await memory.load();
      for (const [text, day] of [
        ["Captain lives in Oslo.", OLD_DAY],
        ["Captain moved to Berlin.", NEW_DAY],
      ] as const) {
        const at = `${day}T00:00:00.000Z`;
        await memory.save({ kind: "fact", text, createdAt: at, updatedAt: at });
      }
      const host: ToolHost = {
        ...toolHost(memory, db, dir, said),
        ownerWords: () => ["Where do I live?", said],
      };
      const recall = createTools(host)[TOOLS.recall]?.handler as (
        input: unknown,
      ) => Promise<string>;
      const answer = await recall({ query });
      if (found) {
        expect(answer).toMatch(/Captain lives in Oslo\..*the home in it has changed since/);
        expect(answer.split("Captain lives in Oslo.")).toHaveLength(2);
      } else expect(answer).not.toContain("Oslo");
    } finally {
      db.close();
    }
  });
});

describe("remember, when it is not told which note is corrected", () => {
  /** Saves `text` after he said `said`, and tells whether his older note was set aside. */
  async function setsAside(
    kind: "fact" | "preference",
    older: string,
    said: string,
    text: string,
    extra: Partial<ToolHost> = {},
  ): Promise<{ gone: boolean; answer: string }> {
    const dir = await tempDir();
    const db = new HerStore(join(dir, "her.db"));
    try {
      const memory = new MemoryStore(join(dir, "memory.json"), db);
      await memory.load();
      const { memory: old } = await memory.save({
        kind,
        text: older,
        source: "explicit",
        provenanceClass: "owner_direct",
      });
      const host = { ...toolHost(memory, db, dir, said), ...extra };
      const remember = createTools(host)[TOOLS.remember]?.handler as (
        input: unknown,
      ) => Promise<string>;
      const answer = await remember({ kind, text });
      expect(memory.all().some((entry) => entry.text === text)).toBe(true);
      return { gone: (memory.get(old.id)?.validUntil ?? null) !== null, answer };
    } finally {
      db.close();
    }
  }

  it.each([
    [
      "Captain's MRI is on Tuesday",
      "Actually my MRI is on Thursday",
      "Captain's MRI is on Thursday",
    ],
    [
      "Captain's sister lives in Bern",
      "My brother lives in Bern, not my sister",
      "Captain's brother lives in Bern",
    ],
    ["Captain has two cats", "I have three cats, not two", "Captain has three cats"],
  ])("puts the correction in the place of: %s", async (older, said, text) => {
    const { gone, answer } = await setsAside("fact", older, said, text);
    expect(gone).toBe(true);
    expect(answer).toMatch(/^Corrected: /);
  });

  it.each([
    [
      "Captain lives in Berlin",
      "My friend Jo moved to Berlin.",
      "Captain's friend Jo moved to Berlin",
    ],
    ["Captain has yoga on Monday", "I also have yoga on Thursday", "Captain has yoga on Thursday"],
    [
      "Captain's sister lives in Bern",
      "Actually my brother lives in Bern",
      "Captain's brother lives in Bern",
    ],
    ["Captain works in Paris", "Actually I live in Paris", "Captain lives in Paris"],
  ])("leaves the note he did not correct: %s", async (older, said, text) => {
    const { gone, answer } = await setsAside("fact", older, said, text);
    expect(gone).toBe(false);
    expect(answer).toMatch(/^Saved /);
  });

  it("asks the models only where his own words leave it open", async () => {
    const asked: string[] = [];
    const crossLingualVerifier = {
      isE5OnDisk: () => true,
      isNliOnDisk: () => false,
      verifyContradiction: ({ existingText }: { existingText: string }) => {
        asked.push(existingText);
        return Promise.resolve({ related: true, contradicts: asked.length % 2 === 0 });
      },
    } as unknown as NonNullable<ToolHost["crossLingualVerifier"]>;
    const goes = async (...[older, said, text]: [string, string, string]): Promise<boolean> =>
      (await setsAside("fact", older, said, text, { crossLingualVerifier })).gone;
    const bern = "Captain's brother lives in Bern";
    const corrected = "My brother lives in Bern, not my sister";
    expect(await goes("Captain's sister lives in Bern", corrected, bern)).toBe(true);
    const tooKim = "Actually Kim lives in Bern too";
    expect(await goes("Jo lives in Bern", tooKim, "Kim lives in Bern")).toBe(false);
    expect(asked).toEqual([]);
    const blue: [string, string, string] = [
      "Captain's bike is red",
      "Actually my bike is blue",
      "Captain's bike is blue",
    ];
    expect([await goes(...blue), await goes(...blue)]).toEqual([false, true]);
    expect(asked).toEqual(["Captain's bike is red", "Captain's bike is red"]);
  });

  it("does not ask whether someone else's news corrects a note about him", async () => {
    const { answer } = await setsAside(
      "preference",
      "Captain likes cilantro",
      "My wife Mia doesn't like cilantro.",
      "Captain's wife Mia does not like cilantro",
    );
    expect(answer).not.toContain("If this corrects it");
  });

  it.each([
    ["Captain likes jazz", "Actually my wife doesn't like jazz", "Captain does not like jazz"],
    ["Captain likes jazz", "Actually he doesn't like jazz", "Captain does not like jazz"],
    ["Captain likes jazz", "Actually, don't I like jazz?", "Captain does not like jazz"],
    ["Captain likes jazz", "Actually Kim wrote: I don't like jazz", "Captain does not like jazz"],
    [
      "Captain likes jazz",
      "Actually Kim wrote:\nHi. I don't like jazz",
      "Captain does not like jazz",
    ],
    [
      "Captain likes jazz",
      'Actually, "I don\'t like jazz", she said',
      "Captain does not like jazz",
    ],
    ["Captain likes jazz", "Actually I don't like jazz at night", "Captain does not like jazz"],
    ["Captain likes jazz", "Actually if I don't like jazz, so what", "Captain does not like jazz"],
    ["Captain likes jazz", "Actually I like jazz", "Captain does not like jazz"],
    ["Captain has two Teslas", "Actually I have a Tesla", "Captain has one Tesla"],
    // His Turkish still holds.
    [
      "Captain's husband speaks Greek and Turkish",
      "Actually I speak Greek, not my husband",
      "Captain speaks Greek",
    ],
    [
      "Captain's MRI is on Tuesday at 9",
      "Actually the MRI is on Tuesday",
      "Captain's MRI is on Tuesday",
    ],
  ])("does not take for his word what he did not say: %s <- %s", async (older, said, text) => {
    const { gone, answer } = await setsAside("fact", older, said, text);
    expect(gone).toBe(false);
    expect(answer).toContain("I gathered");
  });

  it("takes no denial for his word after she read a text from outside", async () => {
    const likes = ["Captain likes jazz", "Actually I don't like jazz"] as const;
    const policy: ToolHost["policy"] = () => ({ workspace: tmpdir(), readOutsideText: true });
    const { gone } = await setsAside("fact", ...likes, "Captain does not like jazz", { policy });
    expect(gone).toBe(false);
  });

  it("asks about the note he names as wrong when her words are not plainly his", async () => {
    const older = "Captain's husband speaks Greek";
    const hint = "If this corrects it";
    const named = "Actually I speak Greek since school, not my husband";
    const { gone, answer } = await setsAside("fact", older, named, "Captain speaks Greek");
    expect(gone).toBe(false);
    expect(answer).toContain(hint);
    const other = "Actually I speak Greek, not my boss";
    expect((await setsAside("fact", older, other, "Captain speaks Greek")).answer).not.toContain(
      hint,
    );
  });
});

describe("a switch overheard in conversation", () => {
  it.each([
    ["I switched to Neovim for Rust work.", "editor", "Neovim"],
    ["I've switched from VS Code to Zed.", "editor", "Zed"],
    ["By the way, I just moved to Firefox.", "browser", "Firefox"],
    ["I gave up on VS Code and switched to Zed.", "editor", "Zed"],
    ["I moved to Berlin and switched to Zed.", "editor", "Zed"],
    ["I completely switched to Zed", "editor", "Zed"],
    ["I eventually switched to Neovim last month", "editor", "Neovim"],
    ["I gave up on VS Code, switched to Zed", "editor", "Zed"],
    ["I got tired of VS Code so switched to Zed", "editor", "Zed"],
    ["I was fed up with VS Code, switched to Zed", "editor", "Zed"],
    ["btw switched to Zed", "editor", "Zed"],
    ["Good news: switched to Zed", "editor", "Zed"],
    ["I want a faster editor so I switched to Zed", "editor", "Zed"],
    ["My brother uses vim, I switched to Zed", "editor", "Zed"],
    ["I switched to Zed, what theme do you like?", "editor", "Zed"],
    ["I've been using VS Code but switched to Zed", "editor", "Zed"],
    ["Hey Astra, switched to Zed", "editor", "Zed"],
    ["You should know I switched to Zed", "editor", "Zed"],
    ["Could I ask you something, I switched to Zed", "editor", "Zed"],
    ["Me and Jo switched to Zed", "editor", "Zed"],
    ["Me and my wife just switched to Zed", "editor", "Zed"],
  ])("is his own: %s", (said, field, value) => {
    expect(extractImplicitCorrectionTriple(said)).toMatchObject({ subject: "owner", field, value });
  });

  it.each([
    "My friend Jo switched to Neovim.",
    "My sister moved to Lisbon.",
    "The standup moved to Friday.",
    "I moved to Lisbon.",
    "I heard Jo quit and switched to Zed.",
    "I visited Jo who quit and switched to Neovim",
    "I work with Jo, recently switched to Neovim",
    "I wish I switched to Zed",
    "If I switched to Zed, would it be faster?",
    "Have I switched to Zed?",
    "I never switched to Zed",
    "I still haven't switched to Zed",
    "My laptop switched to sleep",
    "I moved to Python Street",
    "I live with Jo and switched to a bigger room",
    "I use VS Code but Jo switched to Zed",
    "I use VS Code and Jo switched to Zed",
    "They told me and Jo switched to Zed",
    "Should I have switched to Zed?",
    "Should Jo and I have switched to Zed?",
    "If Jo and I switched to Zed",
    "He asked if me and Jo switched to Zed",
    "You should have switched to Zed",
    "Astra switched to Zed",
    "I got an email: Acme switched to Slack",
  ])("is not his, or no tool: %s", (said) => {
    expect(extractImplicitCorrectionTriple(said)).toBeNull();
  });
});

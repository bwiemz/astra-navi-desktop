import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { buildTurnNotesHelper } from "../src/core/brain/brainPromptAssembly.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { extractImplicitCorrectionTriple } from "../src/core/learner.ts";
import { MemoryStore, type Memory } from "../src/core/memory.ts";
import { aboutSomeoneElse } from "../src/core/memory/noteParties.ts";
import { describeNoteAge, noteSuccession } from "../src/core/memory/noteSuccession.ts";
import { TOOLS } from "../src/core/permissions.ts";
import {
  describeRecalled,
  filterSupersededMemories,
  isHistoricalMemoryQuery,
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
    ["Captain lives in Oslo, Norway.", "Captain has moved to Berlin."],
    ["The user lives in Oslo.", "The user recently moved to Berlin, Germany."],
    ["I live in Oslo.", "I moved to Berlin last week."],
    ["Captain lives in Oslo.", "We moved to Berlin two weeks ago."],
    ["Captain lives in Oslo.", "Captain and his wife moved to Berlin."],
    ["Captain lives in Oslo.", "Captain got a job at Siemens and moved to Berlin."],
    ["Captain lives in Oslo.", "Last week, Captain moved to Berlin."],
    ["Captain lives in Oslo.", "Captain moved into a new flat in Berlin."],
    ["Captain lives in Oslo.", "Captain relocated to Dubai for a new job."],
    ["Captain lives in Oslo.", "Captain moved to São Paulo."],
    ["Captain lives in Oslo.", "Captain moved to St. Louis in May."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin."],
    [
      "Captain lives in Oslo.",
      "Captain moved to Dubai in March 2026 and currently lives in Dubai.",
    ],
    // Drammen is in no list: the sentence itself has to show that it is a place.
    ["Captain lives in Oslo.", "Captain currently lives in Drammen."],
    ["Captain lives in Oslo.", "Captain moved to Drammen, Norway."],
    ["Captain lives in Oslo.", "Captain moved from Oslo to Drammen."],
    ["Captain is living in a small flat in central Oslo.", "Captain moved from Oslo to Berlin."],
    ["Captain lives at Storgata 5 in Oslo.", "Captain moved to Berlin."],
    ["Captain is based in Oslo.", "Captain is now based in Berlin."],
    ["Captain lives in Norway.", "Captain moved to the Netherlands."],
    ["Captain's sister Anna lives in Paris.", "Captain's sister Anna moved to Dublin."],
    ["Captain's parents live in Leeds.", "Captain's parents moved to York."],
    ["Captain and Mia live in Oslo.", "Captain and Mia moved to Berlin."],
    // What follows leaves the move as it is.
    ["Captain lives in Oslo.", "Captain moved from Oslo, Norway to Berlin, Germany."],
    ["Captain lives in Oslo.", "Captain moved to Berlin with his wife Mia last weekend."],
    ["Captain lives in Oslo.", "Captain moved to Berlin on 3 March 2026 for his job at Siemens."],
    ["Captain lives in Oslo.", "Captain moved to Berlin because of Mia's job."],
    ["Captain lives in Oslo.", "Captain moved to Berlin and works at Siemens."],
    ["Captain lives in Oslo.", "Captain moved to Berlin with Mia and lives in Kreuzberg."],
    ["Captain lives in Oslo.", "Captain moved in with Mia in Berlin."],
    // "Now" is about today, whatever is told with it.
    ["Captain lives in Oslo.", "Captain grew up in Leeds and now lives in Berlin."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin with his parents."],
    ["Captain lives in Oslo.", "Captain and Mia are now living in Berlin with their cat."],
    // The same relative under another word.
    ["Captain's mother lives in Leeds.", "Captain's mum moved to York."],
    ["Captain's parents live in Leeds.", "Captain's mum and dad moved to York."],
  ])("hides the old home when the same person moved: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("hidden");
  });

  it.each([
    ["Captain lives in Oslo.", "Captain's friend Jo moved to Lisbon."],
    ["Captain lives in Oslo.", "His parents moved to Spain."],
    ["Captain lives in Oslo.", "Captain's mother moved to a nursing home in Berlin."],
    ["Captain lives in Oslo.", "Jo's cat moved to Berlin."],
    ["Captain's sister Anna lives in Paris.", "Captain moved to Berlin."],
    ["Captain's sister Anna lives in Paris.", "Captain's sister Mia moved to Dublin."],
    ["Captain's parents live in Leeds.", "Anna moved to Dublin."],
    ["Captain's friend Jo lives in Oslo.", "Captain's friend Kim moved to Berlin."],
    ["Captain lives in Oslo.", "The team standup moved to Friday."],
    ["Captain lives in Oslo.", "The team moved to Slack for chat."],
    ["Captain lives in Oslo.", "Captain's phone moved to Android."],
    ["Captain lives in Oslo.", "Captain's office moved to Berlin."],
    ["Captain lives in Oslo.", "The app moved to the new API."],
    ["Captain lives in Oslo.", "Captain moved the server to Frankfurt."],
    ["Captain lives in Oslo.", "Captain moved the meeting to Friday."],
    ["Captain lives in Oslo.", "Captain is thinking about moving to Berlin."],
    ["Captain lives in Berlin.", "Captain moved to Berlin in 2020."],
    // Only the home is over; what else ties him to the old city still holds.
    ["Captain was born in Oslo.", "Captain moved from Oslo to Berlin."],
    ["Captain works in Oslo.", "Captain moved from Oslo to Berlin."],
    ["Captain's sister Anna lives in Oslo.", "Captain moved from Oslo to Berlin."],
    ["Captain's mother lives in Leeds.", "Captain's father moved to York."],
    ["Captain's mother lives in Leeds.", "Jo's mother moved to York."],
    ["Captain's son lives in Leeds.", "Captain's daughter moved to York."],
    ["Captain lives in Oslo.", "Captain's 60th birthday moved to Berlin."],
    ["Captain lives in Oslo.", "Captain's Friday moved to Berlin."],
  ])("leaves the note alone when someone or something else moved: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("left alone");
  });

  it.each([
    // Not known to be a place, or not a move of his home.
    ["Captain lives in Oslo.", "Captain moved to Android last week."],
    ["Captain lives in Oslo.", "Captain moved to Slack."],
    ["Captain lives in Oslo.", "Captain moved to the new API."],
    ["Captain lives in Oslo.", "Captain moved to the Berlin office."],
    ["Captain lives in Oslo.", "Captain moved to a new job in Berlin."],
    // Not for good, not yet, or long ago.
    ["Captain lives in Oslo.", "Captain moved to Berlin for three months."],
    ["Captain lives in Oslo.", "Captain temporarily moved to Berlin."],
    ["Captain lives in Oslo.", "Captain has not moved to Berlin yet."],
    ["Captain lives in Oslo.", "Captain moved to Paris in 2009."],
    ["Captain lives in Oslo.", "Captain moved to Paris as a child."],
    // Perhaps the same home, or a second one.
    ["Captain lives in Oslo.", "Captain moved to Norway."],
    ["Captain lives in Oslo.", "Captain moved to the UK with his family."],
    ["Captain lives in Oslo.", "Captain lives in Berlin."],
    ["Captain lives in Oslo.", "Captain moved to Berlin but kept his home in Oslo."],
    // Who moved is not said.
    ["Captain lives in Oslo.", "He moved to Lisbon."],
    ["Captain lives in Oslo.", "Captain met Jo last year. She moved to Lisbon."],
    ["Captain lives in Oslo.", "Captain says Jo quit and moved to Lisbon."],
    ["Captain lives in Oslo.", "Marten moved to Berlin."],
    ["Captain lives in Oslo.", "Captain's family moved to Berlin."],
    ["Captain and Mia live in Oslo.", "Captain moved to Berlin."],
    ["Captain's sister Anna lives in Paris.", "Anna moved to Dublin."],
    ["Captain's sister lives in Paris.", "Captain's sister Anna moved to Dublin."],
    // The one named right before "now living in" may be meant.
    ["Captain lives in Oslo.", "Captain has a sister Anna, now living in Berlin."],
    ["Captain lives in Oslo.", "Captain has a brother, Tom, now living in Berlin."],
    ["Captain lives in Oslo.", "Captain has a sister Anna (now living in Berlin)."],
    ["Captain lives in Oslo.", "Captain has two kids, Lea and Max, both now living in Berlin."],
    ["Captain lives in Oslo.", "Captain is friends with Jo, currently living in Lisbon."],
    ["Captain lives in Oslo.", "Captain is dating Mia, now living in Berlin."],
    ["Captain lives in Oslo.", "Captain works for a startup, now based in Berlin."],
    ["Captain lives in Oslo.", "Captain has a brother and a sister, currently living in Berlin."],
    ["Captain lives in Oslo.", "Captain has a sister named Anna, recently moved to Berlin."],
    ["Captain lives in Oslo.", "Captain and Jo's project moved to Berlin."],
    // His life story, a stop on the way, or a game.
    ["Captain lives in Oslo.", "Captain moved to Berlin after university."],
    ["Captain lives in Oslo.", "Captain grew up in Leeds and moved to Berlin after school."],
    ["Captain lives in Oslo.", "Captain was born in Leeds and moved to Berlin."],
    ["Captain lives in Oslo.", "Captain moved to Berlin with his parents."],
    ["Captain lives in Oslo.", "Captain moved to Berlin, aged five."],
    ["Captain lives in Oslo.", "Captain moved to Berlin for college."],
    ["Captain lives in Oslo.", "Captain moved to Berlin to study physics."],
    ["Captain lives in Oslo.", "Captain moved to Berlin, where he met Mia."],
    ["Captain lives in Oslo.", "Captain moved to Berlin, then to Hamburg."],
    ["Captain lives in Oslo.", "Captain moved to Berlin. Later he moved to Hamburg."],
    ["Captain lives in Oslo.", "Captain moved in with his parents in Berlin."],
    ["Captain lives in Oslo.", "Captain moved from Leeds to Berlin."],
    ["Captain lives in Oslo.", "Captain worked in London and moved to Berlin."],
    ["Captain lives in Oslo.", "Captain moved to Berlin (in the game)."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin during the week."],
    // Perhaps the same person by now, or one of the two.
    ["Captain's girlfriend Mia lives in Leeds.", "Captain's wife Mia moved to York."],
    ["Captain's kid lives in Leeds.", "Captain's son moved to York."],
    ["Captain's parents live in Leeds.", "Captain's mum moved to York."],
    ["Captain's wife lives in Paris.", "Mia moved to Dublin."],
  ])("shows both with their dates when it is not certain: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("both dated");
  });

  it.each([
    ["Captain lives in Oslo and is allergic to nuts.", "Captain moved to Berlin."],
    ["Captain lives in Oslo with his wife Mia.", "Captain moved to Berlin."],
    ["Captain moved to Dubai.", "Captain moved to Berlin."],
    ["Captain lives in Oslo.", "Captain no longer lives in Oslo."],
    ["Captain lives in Oslo.", "Captain used to live in Oslo."],
  ])("keeps what else a note says and marks its home as past: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("marked out of date");
  });

  it("knows the user by the name he goes by", () => {
    const move = ["Captain lives in Oslo.", "Marten moved to Berlin."] as const;
    expect(outcome(...move)).toBe("both dated");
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
    expect(outcome(home, "Boss moved to Lisbon.", { userAddress: "Boss" })).toBe("both dated");
  });

  it("reads a note with a thousand homes in no more time than its length asks for", () => {
    const long = `Captain ${"lives in Oslo and ".repeat(5000)}`;
    const start = performance.now();
    expect(outcome(long, `${long}moved to Berlin`)).not.toBe("hidden");
    // Comparing every home with every other one took minutes here.
    expect(performance.now() - start).toBeLessThan(5000);
  });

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
    [
      "Captain's main workstation runs Ubuntu 22.04.",
      "Captain switched the main workstation from Ubuntu to Arch Linux.",
    ],
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed."],
    ["Captain drives a Volvo.", "Captain replaced his Volvo with a Tesla."],
    ["Captain works at Acme.", "Captain moved from Acme to Globex."],
    ["Captain drinks tea.", "Captain switched from tea to coffee."],
    ["Captain's team uses Slack.", "Captain's team switched from Slack to Teams in March."],
    ["Captain's NAS runs Debian.", "The NAS was migrated from Debian to TrueNAS."],
    // What sort of thing changed, in the plural or not.
    ["Captain's browser is Chrome.", "Captain switched browsers from Chrome to Firefox."],
    ["Captain's bank is Chase.", "Captain switched banks from Chase to Ally."],
    ["Captain's gym is FitX.", "Captain changed gyms from FitX to McFit in March."],
    ["Captain drives a Volvo.", "Captain switched cars from a Volvo to a Tesla."],
    ["Captain's yoga class is on Monday.", "Captain's yoga classes moved from Monday to Friday."],
    // The change is limited to where the older note holds.
    ["Captain uses Chrome at work.", "Captain switched from Chrome to Firefox at work."],
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed last week and loves it."],
    ["Captain uses VS Code.", "Captain got tired of it and switched from VS Code to Zed."],
  ])("hides what it changed: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("hidden");
  });

  it.each([
    ["Captain uses VS Code.", "Jo switched from VS Code to Zed."],
    ["Captain uses an iPhone.", "Captain's sister Anna switched from iPhone to Pixel."],
    ["Captain drives a Volvo.", "Captain's father replaced his Volvo with a Tesla."],
    ["Captain uses Slack.", "Captain's team switched from Slack to Teams."],
    ["Captain has choir on Monday.", "Captain changed the standup from Monday to Friday."],
    ["Captain's friend Bob lives in Paris.", "Captain changed his name from Bob to Rob."],
    ["Captain's friend Jo uses VS Code.", "Captain switched from VS Code to Zed."],
    ["Captain's wife's bank is Chase.", "Captain switched banks from Chase to Ally."],
    ["Captain has choir on Monday.", "Captain changed classes from Monday to Friday."],
  ])("leaves alone what belongs to someone or something else: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("left alone");
  });

  it.each([
    ["Captain uses Chrome at work.", "Captain switched from Chrome to Firefox at home."],
    ["Captain uses Chrome at work.", "Captain switched from Chrome to Firefox."],
    ["Captain uses VS Code for work.", "Captain switched from VS Code to Zed for his hobby."],
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed for Rust."],
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed on his laptop."],
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed in 2019."],
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed, then back."],
    ["Captain works at Acme in the finance team.", "Captain changed jobs from Acme to Globex."],
  ])("shows both with their dates when only a part may have changed: %s / %s", (older, newer) => {
    expect(outcome(older, newer)).toBe("both dated");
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
      ["profile", "Captain moved to Android.", NEW_DAY],
    ]);
    const shown = store.snapshot(4000);
    expect(shown).toContain(`Captain lives in Oslo. (saved ${OLD_DAY}) [`);
    expect(shown).toContain(`Captain moved to Android. (saved ${NEW_DAY}) [`);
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
    ];
    async function notesFor(
      text: string,
      options: { tainted?: boolean; leavesMachine?: boolean } = {},
      extra: { given?: readonly string[]; excluded?: string } = {},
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
        saidBefore: undefined,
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

describe("a question about someone's past", () => {
  it.each([
    "Before I moved to Dubai, which city was I living in during January 2026?",
    "Where did I use to live?",
    "Where did I live in 2023?",
    "Which OS did I run before Arch?",
    "What was my old city in 2025?",
    "What was my previous job?",
    "what's my old address?",
    "Do you remember where I used to work?",
    "Tell me about my old apartment.",
    "When I lived in Oslo, which gym did I go to?",
    "Which places have I lived in?",
    "List my previous addresses",
    "What is my address history?",
    "Where did Anna live before Dublin?",
    "What OS was on my workstation before Arch?",
    "Hey, can you tell me where I lived before Dubai?",
    "And before that?",
    // His old address is a part of his past in any sentence.
    "I need my previous address for a tax form",
    "Fill in my previous address on this form",
    "Can you look up my old address?",
    "Tell the bank my former address",
    "I forgot my old address",
    "whats my old adress",
    "My previous address?",
    "previous address",
    "Address history",
    "my address in 2023?",
    "What was the name of my old street?",
    "What was the zip code of my previous flat?",
    "What was my zip code in Mexico?",
    "Can you check where I lived before Dubai?",
    "What do you remember about my life before Dubai?",
    "What do you know about my past?",
    "where was home before Dubai?",
    "What was the address before we moved?",
    "where did anna live before dublin?",
    "Where did the captain live before?",
    "where'd I live before?",
    "Where am I originally from?",
    "What OS was on the main workstation before Arch Linux?",
    "以前どこに住んでいた？",
    "引っ越す前にどこに住んでいたか覚えてる？",
    "我之前住在哪里？",
  ])("is one: %s", (query) => {
    expect(isHistoricalMemoryQuery(query)).toBe(true);
  });

  it.each([
    "Run the tests before you commit the change please",
    "Which restaurants are near where I live, I want to eat before the film?",
    "Rename the old folder to archive and open it",
    "Can you rename my old folder to archive?",
    "Where is my old folder?",
    "How do I wipe my old laptop before selling it?",
    "Where do I live and what is the weather there?",
    "Can you remind me before my flight?",
    "How old am I?",
    "Show me the git history",
    "What's the original price?",
    "What was the previous version of the API?",
    "Did it build before the change?",
    "How do I get used to the new keyboard?",
    "Which command is used to list files?",
    "I used to like jazz, play some",
    "What is the timeline for the release?",
    "What was my last question?",
    "What did I ask you earlier?",
    "Did I lock the door?",
    "What should I pack before the trip?",
    "Clear the address bar and open my old home folder",
    "Is the new home page better than the old home page?",
    "Which restaurants are in the old town?",
    "My old laptop is slow, where do I live?",
    "コミットする前にテストを実行して",
    "寝る前に何を食べるべき？",
    "提交之前请运行测试",
    "吃饭之前我应该做什么？",
    "Add a city field to the old address form",
  ])("is none: %s", (query) => {
    expect(isHistoricalMemoryQuery(query)).toBe(false);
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
      const recall = createTools(toolHost(memory, db, dir, said))[TOOLS.recall]?.handler as (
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
      const host = toolHost(memory, db, dir, said);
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
      "Captain drives a Volvo",
      "Actually I no longer drive a Volvo.",
      "Captain no longer drives a Volvo",
    ],
    ["Captain eats meat", "I don't eat meat anymore.", "Captain does not eat meat"],
    ["Captain lives in Oslo", "Actually I live in Berlin, not Oslo", "Captain lives in Berlin"],
    [
      "Captain's sister is named Mia",
      "Actually her name is Mira, not Mia.",
      "Captain's sister is named Mira",
    ],
    [
      "Captain's sister Mia lives in Paris",
      "Actually her name is Mira, not Mia.",
      "Captain's sister Mira lives in Paris",
    ],
    [
      "Captain's sister Anna lives in Paris",
      "Actually Anna lives in Dublin.",
      "Captain's sister Anna lives in Dublin",
    ],
    [
      "Captain's mom is allergic to cats",
      "Actually my mother isn't allergic to cats.",
      "Captain's mother is not allergic to cats",
    ],
    [
      "Captain's mother lives in Leeds",
      "My mum doesn't live in Leeds anymore, she lives in York.",
      "Captain's mum lives in York, not Leeds",
    ],
    [
      "Captain's girlfriend eats meat",
      "Actually my partner does not eat meat.",
      "Captain's partner does not eat meat",
    ],
    ["Captain's boss is Kim", "My manager isn't Kim.", "Captain's manager is not Kim"],
    [
      "Captain's son is 5 years old",
      "Actually my kid is 6 years old, not 5.",
      "Captain's kid is 6 years old",
    ],
    [
      "Captain's sister is Anna",
      "Actually Anna is my cousin, not my sister.",
      "Captain's cousin is Anna",
    ],
    [
      "Captain plays tennis on Monday",
      "I don't play tennis on Monday anymore.",
      "Captain does not play tennis on Monday",
    ],
  ])("puts the correction in the place of: %s", async (older, said, text) => {
    expect((await setsAside("fact", older, said, text)).gone).toBe(true);
  });

  it.each([
    [
      "Captain lives in Berlin",
      "My friend Jo moved to Berlin.",
      "Captain's friend Jo moved to Berlin",
    ],
    ["Captain's sister Anna lives in Paris", "I moved to Paris.", "Captain moved to Paris"],
    [
      "Captain drives a Volvo",
      "My friend Jo no longer drives a Volvo.",
      "Captain's friend Jo no longer drives a Volvo",
    ],
    [
      "Captain eats meat",
      "My sister Anna doesn't eat meat.",
      "Captain's sister Anna does not eat meat",
    ],
    [
      "Captain's friend Jo lives in Paris",
      "My friend Kim doesn't live in Paris anymore.",
      "Captain's friend Kim no longer lives in Paris",
    ],
    // A denial, or a place in both, does not make two notes about the same thing.
    ["Captain's wifi password is on the fridge", "I don't eat pork.", "Captain does not eat pork"],
    ["Captain likes cilantro", "I don't like Mondays.", "Captain does not like Mondays"],
    ["Captain's bank is in Paris", "I moved to Paris.", "Captain moved to Paris"],
    // A denial about another day, another place or another owner's pet.
    [
      "Captain plays tennis on Monday",
      "I don't play tennis on Friday.",
      "Captain does not play tennis on Friday",
    ],
    [
      "Captain's team meets in Paris",
      "Our team doesn't meet in Rome.",
      "Captain's team does not meet in Rome",
    ],
    [
      "Captain owns a cat named Rex",
      "Our neighbour's cat isn't named Rex.",
      "The neighbour's cat is not named Rex",
    ],
    [
      "Captain's mother is allergic to cats",
      "My father isn't allergic to cats.",
      "Captain's father is not allergic to cats",
    ],
    ["Captain's boss is Kim", "My sister isn't Kim.", "Captain's sister is not Kim"],
  ])("leaves the note he did not correct: %s", async (older, said, text) => {
    const { gone, answer } = await setsAside("fact", older, said, text);
    expect(gone).toBe(false);
    expect(answer).toMatch(/^Saved /);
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

  it("tells who a note opens with", () => {
    const names = ["Captain"];
    expect(aboutSomeoneElse("Captain lives in Oslo", "Captain's best friend Jo moved", names)).toBe(
      true,
    );
    expect(aboutSomeoneElse("Captain lives in Oslo", "Jo moved to Oslo", names)).toBe(true);
    expect(
      aboutSomeoneElse("Captain has a sister named Mia", "Captain's sister is named Mira", names),
    ).toBe(false);
    expect(aboutSomeoneElse("Captain's laptop is a Dell", "Captain sold the laptop", names)).toBe(
      false,
    );
    expect(
      aboutSomeoneElse("Captain's editor is VS Code", "Zed is Captain's editor now", names),
    ).toBe(false);
    expect(
      aboutSomeoneElse("Captain's dog is called Rex", "Captain's cat is called Rex", names),
    ).toBe(false);
    expect(
      aboutSomeoneElse("Captain's dog is called Rex", "Captain's cat hates the vet", names),
    ).toBe(true);
    expect(aboutSomeoneElse("艦長は東京に住んでいる", "Captain's friend Jo moved", names)).toBe(
      false,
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
  ])("is not his, or no tool: %s", (said) => {
    expect(extractImplicitCorrectionTriple(said)).toBeNull();
  });
});

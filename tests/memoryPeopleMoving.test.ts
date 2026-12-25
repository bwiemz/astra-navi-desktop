import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { buildTurnNotesHelper } from "../src/core/brain/brainPromptAssembly.ts";
import type { Embedder } from "../src/core/embedder.ts";
import { extractImplicitCorrectionTriple } from "../src/core/learner.ts";
import { MemoryStore, type Memory } from "../src/core/memory.ts";
import { compareOpenings } from "../src/core/memory/noteParties.ts";
import { buildMemorySnapshot } from "../src/core/memory/recall.ts";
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
    // Several who share the verb.
    ["Captain lives in Oslo.", "Captain, Mia and the kids moved to Berlin."],
    ["Captain lives in Oslo.", "My wife and I have recently moved to Berlin."],
    ["Captain lives in Oslo.", "Captain and Mia are both now living in Berlin."],
    // Whatever is told before, the one named right before the verb moved.
    ["Captain lives in Oslo.", "Captain and Mia are divorced and Captain now lives in Berlin."],
    ["Mia lives in Oslo.", "Captain and Mia are divorced and Mia now lives in Berlin."],
    ["Captain lives in Oslo.", "Mia sold the flat and Captain moved to Berlin."],
    ["Captain lives in Oslo.", "Because of Mia's job, Captain moved to Berlin."],
    ["Captain lives in Oslo.", "Good news: Captain moved to Berlin!"],
    ["Captain's sister Anna lives in Paris.", "Captain: my sister Anna moved to Dublin."],
    ["Captain lives in Oslo.", "Captain, 40 years old, moved to Berlin."],
    // The app's own notes call him "Owner".
    ["Owner lives in Oslo.", "Owner moved to Berlin."],
    ["Captain lives in Oslo.", "Owner moved to Berlin."],
    ["The owner lives in Oslo.", "The owner moved to Berlin."],
    // What is told with "now" and leaves it as it is.
    ["Captain lives in Oslo.", "Captain now lives in Berlin near the river."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin after his divorce."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin and works at Siemens."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin, which he loves."],
    ["Captain lives in Oslo.", "Captain was a student in Leeds and now lives in Berlin."],
    ["Captain lives in Oslo.", "Captain moved to Berlin for work."],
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
    ["Captain lives in Oslo.", "User: my brother moved to Berlin."],
    ["Captain lives in Oslo.", "Captain: my sister Anna moved to Berlin."],
    ["Captain lives in Oslo.", "The owner of the flat moved to Berlin."],
    ["Captain lives in Oslo.", "Captain and his brother fell out and his brother moved to Berlin."],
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
    ["Captain's cousin lives in Leeds.", "Captain's cousin moved to York."],
    ["Captain's girlfriend lives in Leeds.", "Captain's new girlfriend moved to York."],
    // He is named first, and then someone else moved.
    ["Captain lives in Oslo.", "Captain and Mia have a daughter, Lena, who now lives in Berlin."],
    ["Captain lives in Oslo.", "Captain and Mia have a son who moved to Berlin."],
    ["Captain lives in Oslo.", "Captain and Mia are divorced and she now lives in Berlin."],
    ["Captain lives in Oslo.", "Captain and Mia broke up and she moved to Berlin."],
    ["Captain lives in Oslo.", "Captain and Jo are best friends, Jo now lives in Berlin."],
    ["Captain lives in Oslo.", "Captain and Tom are brothers, and Tom now lives in Berlin."],
    ["Captain lives in Oslo.", "Captain and Tom sold the company and Tom moved to Berlin."],
    ["Captain lives in Oslo.", "Captain moved to Berlin, Mia stayed and now lives in Paris."],
    ["Captain lives in Oslo.", "Captain, my brother moved to Berlin."],
    ["Captain lives in Oslo.", "Captain (his brother moved to Berlin)."],
    ["Captain and Mia live in Oslo.", "Captain and Mia broke up and she moved to Berlin."],
    [
      "Captain's sister Anna lives in Paris.",
      "Captain's sister Anna and Tom broke up and he moved to Berlin.",
    ],
    ["Captain's sister Anna lives in Paris.", "Captain's sister Anna, her husband moved to York."],
    // True in one setting only.
    ["Captain lives in Oslo.", "In the game, Captain now lives in Berlin."],
    ["Captain lives in Oslo.", "On paper, Captain moved to Berlin."],
    // The owner of a flat is not plainly him.
    ["Captain lives in Oslo.", "The owner moved to Berlin and rents the flat to Captain."],
    ["Captain lives in Oslo.", "The new owner moved to Berlin."],
    ["Captain lives in Oslo.", "The old owner moved to Berlin."],
    ["Captain lives in Oslo.", "Captain's landlord, the owner, moved to Berlin."],
    ["Captain lives in Oslo.", "Captain's landlord sold the flat. The new owner lives in Berlin."],
    ["The owner lives in Oslo.", "The new owner moved to Berlin."],
    // A stay for a time, with his home perhaps elsewhere.
    ["Captain lives in Oslo.", "Captain is currently based in Berlin for work."],
    ["Captain lives in Oslo.", "Captain is currently living in Berlin as an exchange student."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin while his flat is being renovated."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin where he is doing a semester."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin because his flat is being renovated."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin and studies at the TU."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin with a sublet."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin and Paris."],
    ["Captain lives in Oslo.", "Captain moved to Berlin to work on a short project."],
    ["Captain lives in Oslo.", "Captain had moved to Berlin."],
    ["Captain lives in Oslo.", "Captain moved to Berlin to join a six-week course."],
    ["Captain lives in Oslo.", "Captain moved to Berlin to work the Christmas market."],
    ["Captain lives in Oslo.", "Captain moved to Florence's."],
    // What someone else wrote, or what may not be so: "I" and "we" are not plainly him.
    ["Captain lives in Oslo.", "Anna texted: we moved to Berlin last week."],
    ["Captain lives in Oslo.", "Message from Jo: I moved to Berlin."],
    ["Captain lives in Oslo.", "Rumour: Captain moved to Berlin."],
    ["Captain lives in Oslo.", "Captain translated the sentence: I moved to Berlin."],
    ["Captain lives in Oslo.", "Anna wrote: we sold the flat. We moved to Berlin."],
    // The note itself takes the move back.
    ["Captain lives in Oslo.", "Captain moved to Berlin. But it fell through."],
    ["Captain lives in Oslo.", "Captain moved to Berlin. It didn't work out, he is back home."],
    ["Captain lives in Oslo.", "Captain moved to Berlin. The move was called off."],
    ["Captain lives in Oslo.", "Captain moved to Berlin. He changed his mind."],
    ["Captain lives in Oslo.", "Captain moved to Berlin and has since moved home."],
    ["Captain lives in Oslo.", "Captain moved to Berlin and has now left again."],
    ["Captain lives in Oslo.", "Captain now lives in Berlin. He no longer likes it there."],
    // One of them says nothing about all of them, nor the other way round.
    ["Captain's mother lives in Leeds.", "Captain's parents moved to York."],
    ["Captain's grandmother lives in Leeds.", "Captain's grandparents moved to York."],
    ["Captain's kids live in Leeds.", "Captain's son moved to York."],
    ["Captain's son lives in Leeds.", "Captain's kids moved to York."],
    ["Captain and Mia live in Oslo.", "Mia moved to Berlin."],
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
    ["Captain uses VS Code.", "Captain: my brother switched from VS Code to Zed."],
    ["Captain uses VS Code.", "Captain and Mia split up and Mia switched from VS Code to Zed."],
    ["Captain uses VS Code.", "Anna wrote: I switched from VS Code to Zed."],
    ["Captain uses VS Code.", "Message from Jo: we switched from VS Code to Zed."],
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
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed. He switched back in May."],
    ["Captain uses VS Code.", "Captain switched from VS Code to Zed. It didn't last."],
    ["Captain uses VS Code.", "The owner switched from VS Code to Zed."],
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
    "And before that",
    "And before Berlin?",
    "and before berlin?",
    "What about before Berlin?",
    "Before Berlin, where was home?",
    "I need the address I had before moving",
    "What's the address I had in Oslo?",
    "The visa form asks for my last three addresses",
    "The form wants all addresses of the last five years",
    "places I've lived",
    "My previous employer's name?",
    "Do you remember where I was living last year?",
    "Tell me about my time in Oslo",
    "Was Oslo my home?",
    "How many times have I moved?",
    "Did my address change?",
    // When it is all he says, any old thing of his is meant.
    "my previous car?",
    "my old dentist's name?",
    "my old phone number?",
    "my ex landlord's name?",
    "Previous city?",
    "former home address?",
    "home before Berlin?",
    "What was the name of my old company?",
    "what was my old email address",
    "wasn't my home in Oslo before?",
    "didnt i live in oslo before",
    "my home used to be in Oslo, right?",
    "Do I still live in Oslo?",
    "in which country did i live before",
    "weather where I lived before",
    "I moved to Berlin from where?",
    "what's my move history?",
    "timeline of my homes",
    "Before that?",
    "And the one before that?",
    "What about earlier?",
    "And previously?",
    "what was it before?",
    "last home before Berlin?",
    "Have I always lived in Berlin?",
    "what's my ex address",
    "all my homes so far",
    "my address last year?",
    "What was the standup day before Friday?",
    "When was the standup before it moved?",
    "what editor did jo use before",
    "what's the previous OS on my workstation?",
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
    "And before lunch?",
    "And before Monday?",
    "And before the meeting?",
    "And before John arrives?",
    "Earlier today I ate, what now?",
    "Can we do it earlier?",
    "The one before that was better",
    "Before Friday, what do I have to finish?",
    "Before lunch, clear my desk",
    "Send it to the address I gave you",
    "How many times have I moved this file?",
    "Is this my home folder?",
    "How is my time in June planned?",
    "コミットする前にテストを実行して",
    "寝る前に何を食べるべき？",
    "提交之前请运行测试",
    "吃饭之前我应该做什么？",
    "Add a city field to the old address form",
    "previous track",
    "Previous version?",
    "My old folder?",
    "What did you say before?",
    "What did I ask you before?",
    "What do I have to do before Friday?",
    "Where does it still say Oslo?",
    "Move the file from the desktop",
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
    [
      "Captain drives a Volvo to work",
      "I don't drive a Volvo because it broke down.",
      "Captain does not drive a Volvo because it broke down",
    ],
    [
      "Captain drives a Volvo to work",
      "I don't drive a Volvo, I cycle.",
      "Captain does not drive a Volvo, he cycles",
    ],
    [
      "Captain drinks coffee every morning",
      "I quit drinking coffee for health reasons.",
      "Captain quit drinking coffee for health reasons",
    ],
    ["Captain loves spicy food", "I don't like spicy food.", "Captain does not like spicy food"],
    [
      "Captain studies physics in Leeds",
      "I don't study physics.",
      "Captain does not study physics",
    ],
    [
      "Captain's son Leo goes to Oak School",
      "Leo doesn't go to Oak School anymore.",
      "Captain's son Leo does not go to Oak School anymore",
    ],
    [
      "The main server runs Debian",
      "The main server does not run Debian.",
      "The main server does not run Debian",
    ],
    // The thing itself may be written with a capital.
    [
      "Captain's MRI is on Tuesday",
      "Actually the MRI is on Thursday, not Tuesday",
      "Captain's MRI is on Thursday",
    ],
    ["MRI on Tuesday at 9", "Actually the MRI is on Thursday at 9", "MRI on Thursday at 9"],
    [
      "Captain's GPU is an RTX 4070",
      "Actually it's an RTX 4080, not 4070",
      "Captain's GPU is an RTX 4080",
    ],
    ["Captain's NAS has 8 TB", "Actually the NAS has 16 TB now", "Captain's NAS has 16 TB"],
    ["Captain's VPN costs 5 euros", "Actually my VPN costs 7 euros", "Captain's VPN costs 7 euros"],
    ["Captain's BMW is blue", "Actually my BMW is black", "Captain's BMW is black"],
    [
      "Captain's MacBook has 16 GB of RAM",
      "Actually the MacBook has 32 GB",
      "Captain's MacBook has 32 GB of RAM",
    ],
    [
      "Captain has Spanish class on Monday",
      "Actually Spanish class is on Tuesday, not Monday",
      "Captain has Spanish class on Tuesday",
    ],
    ["Captain has a PS4", "Actually I have a PS5, not a PS4", "Captain has a PS5"],
    [
      "The IKEA delivery comes on Monday",
      "Actually the IKEA delivery comes on Wednesday",
      "The IKEA delivery comes on Wednesday",
    ],
    ["Rex weighs 20 kilos", "Actually Rex weighs 22 kilos", "Rex weighs 22 kilos"],
    [
      "Captain's Brother printer is on the desk",
      "Actually the Brother printer is on the shelf",
      "Captain's Brother printer is on the shelf",
    ],
    // He says himself which word was wrong, without "actually".
    [
      "Captain's birthday is in May",
      "My birthday isn't in May, it's in June",
      "Captain's birthday is in June",
    ],
    [
      "Captain's parents live in Leeds",
      "Actually my parents live in York, not Leeds",
      "Captain's parents live in York",
    ],
    // He says what was wrong, without a word like "actually".
    ["Captain has a PS4", "I don't have a PS4, I have a PS5", "Captain has a PS5"],
    [
      "Captain's MRI is on Tuesday",
      "The MRI isn't on Tuesday, it's on Friday",
      "Captain's MRI is on Friday",
    ],
    [
      "Captain's wife likes sushi",
      "My wife doesn't like sushi, she likes pizza",
      "Captain's wife likes pizza",
    ],
    [
      "Captain's dentist is Dr. Berg",
      "My dentist isn't Dr. Berg, it's Dr. Holm",
      "Captain's dentist is Dr. Holm",
    ],
    // He had named the wrong thing.
    [
      "Captain's dishwasher is broken",
      "Actually the washing machine is broken",
      "Captain's washing machine is broken",
    ],
    [
      "Captain's couch is from IKEA",
      "Actually the sofa is from IKEA",
      "Captain's sofa is from IKEA",
    ],
    [
      "Captain's party is in Paris",
      "Actually the wedding is in Paris",
      "Captain's wedding is in Paris",
    ],
    [
      "Captain's meeting is on Tuesday",
      "Actually the workshop is on Tuesday",
      "Captain's workshop is on Tuesday",
    ],
    [
      "Captain's MRI is on Tuesday",
      "Actually the MRI is on Thursday, and the CT too",
      "Captain's MRI is on Thursday",
    ],
    ["Captain's manager is Kim", "Actually Kim is the director", "Captain's director is Kim"],
    // He says himself whom the older note had wrong.
    [
      "Captain's sister lives in Bern",
      "Actually my brother lives in Bern, not my sister",
      "Captain's brother lives in Bern",
    ],
    [
      "Captain's mother is allergic to penicillin",
      "My father is allergic to penicillin, not my mum",
      "Captain's father is allergic to penicillin",
    ],
    [
      "Captain is allergic to nuts",
      "Actually my wife is allergic to nuts, not me",
      "Captain's wife is allergic to nuts",
    ],
    [
      "Captain speaks Italian",
      "Actually my wife speaks Italian, I don't",
      "Captain's wife speaks Italian",
    ],
    [
      "Captain's sister has a boat",
      "Actually my sister doesn't have a boat, my cousin does",
      "Captain's cousin has a boat",
    ],
    ["Jo lives in Bern", "Actually Kim lives in Bern, not Jo", "Kim lives in Bern"],
    ["Rex is a Beagle", "Actually Rex isn't the Beagle, Max is", "Max is a Beagle"],
    [
      "Captain's sister Anna is a vet",
      "Actually my sister Lena is a vet, not Anna",
      "Captain's sister Lena is a vet",
    ],
    [
      "Captain's parents live in Leeds",
      "Actually my brother lives in Leeds, not my parents",
      "Captain's brother lives in Leeds",
    ],
    [
      "Kim's sister lives in Bern",
      "Actually Jo's sister lives in Bern, not Kim's",
      "Jo's sister lives in Bern",
    ],
    [
      "Captain's car is red",
      "Actually my wife's car is red, not mine",
      "Captain's wife's car is red",
    ],
    [
      "Captain's sister does not eat pork",
      "Actually my brother doesn't eat pork, not my sister",
      "Captain's brother does not eat pork",
    ],
    [
      "Captain's sister lives in Oslo",
      "Actually my brother lives in Oslo and my sister doesn't",
      "Captain's brother lives in Oslo, not his sister",
    ],
    [
      "Captain plays the cello",
      "Actually my wife plays the cello, I don't play anything",
      "Captain's wife plays the cello",
    ],
    [
      "Captain's team lead is on leave",
      "Actually my colleague is on leave, not my team lead",
      "Captain's colleague is on leave",
    ],
    // The counted thing has a capital, and only the number was wrong.
    ["Captain has 16 GB of RAM", "Actually I have 32 GB of RAM", "Captain has 32 GB of RAM"],
    ["Captain has two BMWs", "Actually I have three BMWs", "Captain has three BMWs"],
    [
      "Captain has a couple of Raspberry Pis",
      "Actually I have six Raspberry Pis",
      "Captain has six Raspberry Pis",
    ],
    [
      "Captain has 600 EUR in PayPal",
      "Actually I have 700 EUR in PayPal",
      "Captain has 700 EUR in PayPal",
    ],
    ["Captain has 100 Mbit DSL", "Actually I have 250 Mbit DSL", "Captain has 250 Mbit DSL"],
    // All but one word of it was right.
    ["Captain bought a BMW", "Actually I leased the BMW", "Captain leased a BMW"],
    ["Captain returned the Dell", "Actually I kept the Dell", "Captain kept the Dell"],
    ["Captain likes Paris", "Actually I love Paris", "Captain loves Paris"],
    [
      "Captain was in Rome in March",
      "Actually I was in Milan in March",
      "Captain was in Milan in March",
    ],
    ["Captain hates Mondays", "Actually I love Mondays", "Captain loves Mondays"],
    ["Captain subscribed to Spotify", "Actually I cancelled Spotify", "Captain cancelled Spotify"],
    // Nothing but the denial is new, and he says it himself.
    ["Captain likes jazz", "Actually I don't like jazz", "Captain does not like jazz"],
    ["Captain likes jazz", "No, I don't like jazz", "Captain doesn't like jazz"],
    ["Captain does not like jazz", "Actually I do like jazz", "Captain likes jazz"],
    ["Captain eats meat", "Actually I don't eat meat anymore", "Captain does not eat meat"],
    ["Captain is married", "Actually I'm not married", "Captain is not married"],
    [
      "Captain's wife likes sushi",
      "Actually my wife doesn't like sushi",
      "Captain's wife does not like sushi",
    ],
    ["Captain's car is red", "Actually my car isn't red", "Captain's car is not red"],
    ["Kim lives in Bern", "Actually Kim doesn't live in Bern", "Kim does not live in Bern"],
    ["Captain has two Teslas", "Actually I have one Tesla", "Captain has one Tesla"],
    // Nor has a note about himself a word that the one about another lacks.
    [
      "Captain's husband speaks Greek",
      "Actually I speak Greek, not my husband",
      "Captain speaks Greek",
    ],
    ["Captain's EEG is on Friday", "No, the EEG is on Monday", "Captain's EEG is on Monday"],
    // "Also" goes with the denial, and adds nothing to the older note.
    ["Captain eats meat", "I also don't eat meat anymore", "Captain does not eat meat anymore"],
    ["Captain takes Aspirin", "I also stopped taking Aspirin", "Captain stopped taking Aspirin"],
    ["Captain likes coffee", "Actually I also hate coffee", "Captain hates coffee"],
    ["Captain has two cats", "I also have three cats, not two", "Captain has three cats"],
    [
      "Captain is allergic to nuts",
      "I'm also not allergic to nuts",
      "Captain is not allergic to nuts",
    ],
    [
      "Captain has yoga on Monday",
      "I also have yoga on Thursday, not on Monday",
      "Captain has yoga on Thursday",
    ],
    ["Captain wakes up at 6", "Actually I also wake up at 7", "Captain wakes up at 7"],
    ["Ruth owes Captain 20 EUR", "Actually Ruth owes me 30 EUR", "Ruth owes Captain 30 EUR"],
    ["Ruth owes Captain 20 EUR", "Omar owes me 20 EUR, not Ruth", "Omar owes Captain 20 EUR"],
    // "Too" stands with someone else, or in another sentence.
    ["Captain prefers tea", "Actually I prefer coffee, my wife does too", "Captain prefers coffee"],
    [
      "Captain works at Bosch",
      "Actually I work at Siemens, and my wife works there too",
      "Captain works at Siemens",
    ],
    [
      "Captain's dentist appointment is on Monday",
      "Actually my dentist appointment is on Tuesday. I also need a taxi",
      "Captain's dentist appointment is on Tuesday",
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
    // Another one's relative, another machine, another place, another thing of the kind.
    ["Captain's mother is a nurse", "Kim's mother is not a nurse.", "Kim's mother is not a nurse"],
    [
      "The main server runs Debian",
      "The backup server does not run Debian.",
      "The backup server does not run Debian",
    ],
    [
      "Captain uses Firefox at home",
      "I don't use Firefox at work.",
      "Captain does not use Firefox at work",
    ],
    [
      "Captain uses Firefox at home",
      "I no longer use Firefox at work.",
      "Captain no longer uses Firefox at work",
    ],
    [
      "Captain drinks coffee every morning",
      "I quit drinking tea in the morning.",
      "Captain quit drinking tea in the morning",
    ],
    [
      "Captain likes metal music",
      "I don't like metal chairs.",
      "Captain does not like metal chairs",
    ],
    ["Captain does not like metal chairs", "I like metal music.", "Captain likes metal music"],
    // Another thing with a capital, on the same day or of the same colour.
    [
      "Captain's MRI is on Tuesday",
      "Actually my CT scan is on Tuesday too",
      "Captain's CT scan is on Tuesday",
    ],
    ["Captain's iPhone has 128 GB", "Actually my iPad has 256 GB", "Captain's iPad has 256 GB"],
    ["Captain's dentist is Kim", "Actually my boss is Kim, not Jo", "Captain's boss is Kim"],
    ["Captain works at Acme", "Actually Tom works at Acme", "Captain's friend Tom works at Acme"],
    [
      "Captain's car insurance is with Allianz",
      "My house insurance is not with Allianz, it's with AXA",
      "Captain's house insurance is with AXA, not Allianz",
    ],
    [
      "Captain speaks Spanish",
      "Actually I don't speak Spanish at work",
      "Captain does not speak Spanish at work",
    ],
    // What he denies about somebody else, or about another matter, corrects nothing of his.
    [
      "Captain has a PS4",
      "My brother doesn't have a PS4. I have a new desk",
      "Captain has a new desk",
    ],
    ["Captain likes sushi", "My wife doesn't like sushi. I like pizza", "Captain likes pizza"],
    ["Captain's wife likes sushi", "I don't like sushi, I like pizza", "Captain likes pizza"],
    [
      "Captain's birthday is in May",
      "I'm not free in May. My wedding is in June",
      "Captain's wedding is in June",
    ],
    [
      "Captain's standup is on Tuesday",
      "Actually I'm not free on Tuesday. The dentist appointment is on Friday",
      "Captain's dentist appointment is on Friday",
    ],
    // One of them and all of them, in both directions.
    [
      "Captain's parents are vegan",
      "Actually my mother isn't vegan",
      "Captain's mother is not vegan",
    ],
    [
      "Captain's mother is vegan",
      "Actually my parents aren't vegan",
      "Captain's parents are not vegan",
    ],
    [
      "Captain's kids are allergic to nuts",
      "Actually my son isn't allergic to nuts",
      "Captain's son is not allergic to nuts",
    ],
    [
      "Captain's kids are allergic to nuts",
      "One of my kids is not allergic to nuts",
      "One of Captain's kids is not allergic to nuts",
    ],
    ["Captain and Mia eat meat", "Actually Mia doesn't eat meat", "Mia does not eat meat"],
    // He says himself that both hold.
    [
      "Captain's oven is a Bosch",
      "Actually the dishwasher is a Bosch too",
      "Captain's dishwasher is a Bosch",
    ],
    [
      "Captain's dentist appointment is on Friday",
      "Actually the doctor appointment is also on Friday",
      "Captain's doctor appointment is on Friday",
    ],
    [
      "Captain's oven is a Bosch",
      "Actually the dishwasher is a Bosch, not a Miele",
      "Captain's dishwasher is a Bosch",
    ],
    ["Jo lives in Bern", "Actually Kim lives in Bern as well", "Kim lives in Bern"],
    ["Tom drives a BMW", "Actually Ben also drives a BMW", "Ben drives a BMW"],
    ["Captain's husband speaks Greek", "Actually I speak Greek, too", "Captain speaks Greek"],
    ["Kim lent Captain a drill", "Actually Jo lent me a drill as well", "Jo lent Captain a drill"],
    ["Rex is a Beagle", "Actually not only Rex, Max is a Beagle too", "Max is a Beagle"],
    [
      "Captain is allergic to nuts",
      "Actually my wife is allergic to nuts, not just me",
      "Captain's wife is allergic to nuts",
    ],
    [
      "Captain's sister lives in Bern",
      "My brother lives in Bern, not only my sister",
      "Captain's brother lives in Bern",
    ],
    ["Captain likes Muse", "Actually I like Blur too", "Captain likes Blur"],
    [
      "Captain visited Tokyo in 2019",
      "Actually I also visited Kyoto in 2019",
      "Captain visited Kyoto in 2019",
    ],
    ["Captain drinks tea", "Actually I drink coffee as well", "Captain drinks coffee"],
    [
      "Captain visited Rome in 2019",
      "Actually I visited Rome in 2022 as well",
      "Captain visited Rome in 2022",
    ],
    [
      "Captain plays tennis on Mondays",
      "Actually I also play tennis on Fridays",
      "Captain plays tennis on Fridays",
    ],
    [
      "Captain's sister eats fish",
      "Actually my brother eats fish as well as my sister",
      "Captain's brother eats fish",
    ],
    // Whom he names as the wrong one is not whom the older note is about, or not in this matter.
    [
      "Captain's sister lives in Bern",
      "Actually my brother lives in Bern, not Kim's sister",
      "Captain's brother lives in Bern",
    ],
    [
      "Captain's sister Anna lives in Bern",
      "Actually my brother lives in Bern, not my sister Mia",
      "Captain's brother lives in Bern",
    ],
    [
      "Captain's parents live in Leeds",
      "Actually my brother lives in Leeds, not my mother",
      "Captain's brother lives in Leeds",
    ],
    [
      "Captain and Mia live in Bern",
      "Actually my brother lives in Bern, not me",
      "Captain's brother lives in Bern",
    ],
    [
      "Captain's mother is allergic to penicillin",
      "Actually my father is allergic to nuts, not my mother",
      "Captain's father is allergic to nuts",
    ],
    [
      "Captain's sister lives in Bern",
      "My brother lives in Bern. I'm not visiting my sister this week",
      "Captain's brother lives in Bern",
    ],
    [
      "Captain's sister lives in Bern",
      "My brother lives in Bern, and my sister doesn't like that",
      "Captain's brother lives in Bern",
    ],
    [
      "Captain's brother is allergic to cats",
      "Actually my brother's wife is allergic to dogs",
      "Captain's brother's wife is allergic to dogs",
    ],
    [
      "Captain's team lead is on leave",
      "Actually my colleague is on leave, not my team",
      "Captain's colleague is on leave",
    ],
    [
      "Captain plays the cello",
      "Actually my wife plays the cello, I don't play anything on Sundays",
      "Captain's wife plays the cello",
    ],
    [
      "Captain signed up for Duolingo",
      "Actually my son cancelled Duolingo",
      "Captain's son cancelled Duolingo",
    ],
    // He may do both in Paris, or with Kim, and a number of another's says nothing of his.
    ["Captain works in Paris", "Actually I live in Paris", "Captain lives in Paris"],
    ["Captain works with Kim", "Actually I live with Kim", "Captain lives with Kim"],
    [
      "Captain works on Tuesday",
      "Actually I have an MRI on Tuesday",
      "Captain has an MRI on Tuesday",
    ],
    [
      "Captain has two BMWs",
      "Actually my brother has three BMWs",
      "Captain's brother has three BMWs",
    ],
    ["Captain has 2 Kindles", "Actually the office has 5 Kindles", "The office has 5 Kindles"],
    [
      "Captain's dentist appointment is on Friday",
      "No, the doctor appointment is on Monday",
      "Captain's doctor appointment is on Monday",
    ],
    ["Ruth owes Captain 10 EUR", "Actually Omar owes me 20 EUR", "Omar owes Captain 20 EUR"],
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

  it("tells who a note opens with", () => {
    const aboutSomeoneElse = (...[a, b]: [string, string]): boolean =>
      compareOpenings(a, b, ["Captain"]) === "someone else";
    expect(aboutSomeoneElse("Captain lives in Oslo", "Captain's best friend Jo moved")).toBe(true);
    expect(aboutSomeoneElse("Captain lives in Oslo", "Jo moved to Oslo")).toBe(true);
    expect(
      aboutSomeoneElse("Captain's brother is a vet", "Captain's brother's wife is a vet"),
    ).toBe(true);
    expect(
      aboutSomeoneElse("Captain has a sister named Mia", "Captain's sister is named Mira"),
    ).toBe(false);
    expect(aboutSomeoneElse("Captain's laptop is a Dell", "Captain sold the laptop")).toBe(false);
    expect(aboutSomeoneElse("Captain's editor is VS Code", "Zed is Captain's editor now")).toBe(
      false,
    );
    expect(aboutSomeoneElse("Captain's dog is called Rex", "Captain's cat is called Rex")).toBe(
      false,
    );
    expect(aboutSomeoneElse("Captain's dog is called Rex", "Captain's cat hates the vet")).toBe(
      true,
    );
    expect(aboutSomeoneElse("艦長は東京に住んでいる", "Captain's friend Jo moved")).toBe(false);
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

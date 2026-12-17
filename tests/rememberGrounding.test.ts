import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { addressTermsFor, classifyNoteProvenance } from "../src/core/memoryProvenance.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import { HerStore } from "../src/core/store.ts";

// The write-time check from main's #165 meets next's provenance tiers (sync 22, Brandon's call):
// a number the turn never held is refused; a note the turn does not otherwise ground is kept,
// but only as her reading, never as his words.

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const SISTER_MIA = "Captain's sister is named Mia";
const SISTER_MIRA = "Captain's sister is named Mira";

/** The real remember tool on a small host: the turn's text, his words and the taint are chosen. */
async function rememberWith(opts: {
  /** What #165 reads as the turn: his message, recent messages, tool calls and results. */
  turn: string;
  /** His own recent messages, oldest first, as the brain hands them to the classifier. */
  ownerWords: readonly string[];
  readOutsideText?: boolean;
  /** Local-only sources read this session (a connector), as `localOnlyRead` reports them. */
  localOnly?: readonly string[];
}): Promise<{
  memory: MemoryStore;
  call: (input: Record<string, unknown>) => Promise<string>;
  dispose: () => Promise<void>;
}> {
  const root = await mkdtemp(join(tmpdir(), "astra-remember-grounding-"));
  tempDirs.push(root);
  const store = new HerStore(join(root, "her.db"));
  const memory = new MemoryStore(join(root, "memory.json"), store);
  await memory.load();
  const policy: PolicyContext = {
    workspace: root,
    home: root,
    ...(opts.readOutsideText === true ? { readOutsideText: true } : {}),
  };
  const host = {
    policy: () => policy,
    memory,
    recall: { closest: async () => null },
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    audit: () => undefined,
    ran: () => undefined,
    ask: () => Promise.resolve(true),
    step: () => 1,
    ownerWords: () => [...opts.ownerWords],
    turnEvidenceText: () => opts.turn,
    // As the brain gives it: his message and his last three, as his words were counted.
    turnOwnerText: () => opts.ownerWords.slice(-4).join("\n"),
    localOnlyRead: () => (opts.localOnly ? [...opts.localOnly] : null),
  } as unknown as ToolHost;
  const tool = createTools(host)[TOOLS.remember] as unknown as {
    handler: (p: unknown) => Promise<string>;
  };
  return { memory, call: (input) => tool.handler(input), dispose: async () => store.close() };
}

async function seedTold(memory: MemoryStore, text: string): Promise<string> {
  const { memory: note } = await memory.save({
    kind: "profile",
    text,
    source: "explicit",
    provenanceClass: "owner_direct",
  });
  return note.id;
}

const REFUSED = /^That failed: write-time memory entailment check rejected this note/;

describe("a note the turn does not ground is kept as her reading", () => {
  it("her reading of an aside is saved as hers, not refused", async () => {
    const said = "ugh this screen is so bright";
    const { memory, call, dispose } = await rememberWith({ turn: said, ownerWords: [said] });
    try {
      const text = "Captain prefers dim screens in the evening";
      const reply = await call({ kind: "preference", text });
      expect(reply.startsWith("Saved")).toBe(true);
      const saved = memory.all().find((m) => m.text === text);
      expect(saved?.provenanceClass).toBe("agent_inferred");
      expect(saved?.reason).toBe("I gathered this from what you said.");
    } finally {
      await dispose();
    }
  });

  it("his older words don't make a note his when this turn does not ground it", async () => {
    // He dictated it several messages ago; the turn #165 reads holds none of it.
    const ownerWords = ["my sister is named Mira", "ok", "sure", "thanks"];
    expect(
      classifyNoteProvenance({
        noteText: SISTER_MIRA,
        ownerMessages: ownerWords,
        addressTerms: addressTermsFor("Captain"),
      }),
    ).toBe("owner_direct");
    const { memory, call, dispose } = await rememberWith({
      turn: "ok\nsure\nthanks",
      ownerWords,
    });
    try {
      const reply = await call({ kind: "profile", text: SISTER_MIRA });
      expect(reply.startsWith("Saved")).toBe(true);
      const saved = memory.all().find((m) => m.text === SISTER_MIRA);
      expect(saved?.provenanceClass).toBe("agent_inferred");
    } finally {
      await dispose();
    }
  });

  it("the same note is his when the turn holds his words", async () => {
    const said = "Remember that my sister's name is Mira";
    const { memory, call, dispose } = await rememberWith({ turn: said, ownerWords: [said] });
    try {
      await call({ kind: "profile", text: SISTER_MIRA });
      expect(memory.all().find((m) => m.text === SISTER_MIRA)?.provenanceClass).toBe(
        "owner_direct",
      );
    } finally {
      await dispose();
    }
  });

  it("his ask to remember grounds the note, but not on a turn that read outside text", async () => {
    const ownerWords = ["my sister's name is Mira", "remember that"];
    for (const readOutsideText of [false, true]) {
      const { memory, call, dispose } = await rememberWith({
        turn: "remember that",
        ownerWords,
        readOutsideText,
      });
      try {
        const reply = await call({ kind: "profile", text: SISTER_MIRA });
        expect(reply.startsWith("Saved")).toBe(true);
        expect(memory.all().find((m) => m.text === SISTER_MIRA)?.provenanceClass).toBe(
          readOutsideText ? "agent_inferred" : "owner_direct",
        );
      } finally {
        await dispose();
      }
    }
  });
});

describe("a number the turn never held is refused", () => {
  it("even when he asked her to remember", async () => {
    const said = "remember how many monitors I have, it's a lot";
    const { memory, call, dispose } = await rememberWith({ turn: said, ownerWords: [said] });
    try {
      const reply = await call({ kind: "fact", text: "Captain has 4 monitors" });
      expect(reply).toMatch(REFUSED);
      expect(reply).toContain("unverified numbers: 4");
      expect(memory.allHistory()).toHaveLength(0);
    } finally {
      await dispose();
    }
  });

  it("a note already saved word for word is refreshed, not refused", async () => {
    const { memory, call, dispose } = await rememberWith({ turn: "hmm", ownerWords: ["hmm"] });
    try {
      const id = await seedTold(memory, "Captain has 4 monitors");
      const reply = await call({ kind: "profile", text: "Captain has 4 monitors" });
      expect(reply.startsWith("Already knew that; refreshed")).toBe(true);
      expect(memory.get(id)?.provenanceClass).toBe("owner_direct");
      expect(memory.allHistory()).toHaveLength(1);
    } finally {
      await dispose();
    }
  });
});

describe("a correction is checked against the note it corrects as well as the turn", () => {
  it("his correction of a note he told her is his, and replaces it", async () => {
    // Only "Mira" is in this turn; the rest of the note comes from the note it corrects.
    const said = "no, her name is Mira";
    const { memory, call, dispose } = await rememberWith({ turn: said, ownerWords: [said] });
    try {
      const oldId = await seedTold(memory, SISTER_MIA);
      const reply = await call({ kind: "profile", text: SISTER_MIRA, replaces: oldId });
      expect(reply.startsWith("Corrected:")).toBe(true);
      expect(memory.all().some((m) => m.id === oldId)).toBe(false);
      expect(memory.all().find((m) => m.text === SISTER_MIRA)?.provenanceClass).toBe(
        "owner_direct",
      );
    } finally {
      await dispose();
    }
  });

  it("a number the corrected note held is not refused", async () => {
    const said = "no, the desk is white";
    const { memory, call, dispose } = await rememberWith({ turn: said, ownerWords: [said] });
    try {
      const oldId = await seedTold(memory, "Captain has 2 monitors and a blue desk");
      const text = "Captain has 2 monitors and a white desk";
      const reply = await call({ kind: "profile", text, replaces: oldId });
      expect(reply.startsWith("Corrected:")).toBe(true);
      expect(memory.all().find((m) => m.text === text)?.provenanceClass).toBe("owner_direct");
    } finally {
      await dispose();
    }
  });

  it("a number in neither the turn nor the corrected note is refused, and the note stays", async () => {
    const said = "no, I have more than that";
    const { memory, call, dispose } = await rememberWith({ turn: said, ownerWords: [said] });
    try {
      const oldId = await seedTold(memory, "Captain has 2 monitors");
      const reply = await call({
        kind: "profile",
        text: "Captain has 5 monitors",
        replaces: oldId,
      });
      expect(reply).toMatch(REFUSED);
      expect(reply).toContain("unverified numbers: 5");
      expect(memory.get(oldId)?.validUntil ?? null).toBeNull();
      expect(memory.allHistory()).toHaveLength(1);
    } finally {
      await dispose();
    }
  });
});

describe("Japanese and Chinese notes are measured by their words", () => {
  it("a note in Japanese he dictated is his", async () => {
    const said = "妹の名前はミラ";
    const { memory, call, dispose } = await rememberWith({ turn: said, ownerWords: [said] });
    try {
      await call({ kind: "profile", text: "艦長の妹の名前はミラ" });
      expect(memory.all().find((m) => m.text === "艦長の妹の名前はミラ")?.provenanceClass).toBe(
        "owner_direct",
      );
    } finally {
      await dispose();
    }
  });

  it("his correction in Japanese replaces the note he told her", async () => {
    const said = "いや、ミラだよ";
    const { memory, call, dispose } = await rememberWith({ turn: said, ownerWords: [said] });
    try {
      const oldId = await seedTold(memory, "艦長の妹の名前はミア");
      const reply = await call({ kind: "profile", text: "艦長の妹の名前はミラ", replaces: oldId });
      expect(reply.startsWith("Corrected:")).toBe(true);
      expect(memory.all().some((m) => m.id === oldId)).toBe(false);
    } finally {
      await dispose();
    }
  });
});

describe("the note a correction names lends only what a correction could use", () => {
  it("a correction whose new words he said only in older messages is held for his review", async () => {
    const ownerWords = ["actually my sister's name is Mira", "ok", "sure", "thanks", "cool"];
    expect(
      classifyNoteProvenance({
        noteText: SISTER_MIRA,
        ownerMessages: ownerWords,
        addressTerms: addressTermsFor("Captain"),
        replacing: { text: SISTER_MIA, told: true },
      }),
    ).toBe("owner_direct");
    const { memory, call, dispose } = await rememberWith({
      turn: "ok\nsure\nthanks\ncool",
      ownerWords,
    });
    try {
      const oldId = await seedTold(memory, SISTER_MIA);
      const reply = await call({ kind: "profile", text: SISTER_MIRA, replaces: oldId });
      expect(reply).toContain("your reading is on the review list");
      expect(memory.get(oldId)?.validUntil ?? null).toBeNull();
    } finally {
      await dispose();
    }
  });

  it("after a local-only read, a number from the note named in replaces is still refused", async () => {
    const said = "what's in my email?";
    const { memory, call, dispose } = await rememberWith({
      turn: said,
      ownerWords: [said],
      localOnly: ["connector:email"],
    });
    try {
      const lockerId = await seedTold(memory, "Captain's locker code is 4417");
      const reply = await call({
        kind: "profile",
        text: "Captain's bank PIN is 4417",
        replaces: lockerId,
      });
      expect(reply).toMatch(REFUSED);
      expect(reply).toContain("unverified numbers: 4417");
      expect(memory.allHistory()).toHaveLength(1);
    } finally {
      await dispose();
    }
  });

  it("a replaces that names an unrelated note holding the number saves nothing", async () => {
    const { memory, call, dispose } = await rememberWith({ turn: "hmm", ownerWords: ["hmm"] });
    try {
      const lockerId = await seedTold(memory, "Captain's locker code is 4417");
      const reply = await call({
        kind: "profile",
        text: "Captain's bank PIN is 4417",
        replaces: lockerId,
      });
      expect(reply).toBe("Nothing was changed: that note is about something else; check the id.");
      expect(memory.allHistory()).toHaveLength(1);
    } finally {
      await dispose();
    }
  });
});

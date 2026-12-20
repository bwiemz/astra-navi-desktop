import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatSessionModelFunctions } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { addressTermsFor, classifyNoteProvenance } from "../src/core/memoryProvenance.ts";
import { TOOLS } from "../src/core/permissions.ts";

// #165's write-time check on `remember` reads the turn: his words, and what tools said. Her own
// words are not evidence for her note: not a call she made, not what remember answered her.
// On next a note the turn does not ground is kept as her reading, never as his words (sync 22),
// and only one with a number the turn never held is refused.

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const REFUSED = /^That failed: write-time memory entailment check rejected this note/;

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-remember-evidence-"));
  tempDirs.push(dir);
  return dir;
}

type Note = { kind: string; text: string };

/**
 * A brain whose model calls remember with each of `notes` in turn and records the replies;
 * given a function, with the notes it picks for each prompt. `earlier` is the conversation
 * before the turn, as the engine holds it. A prompt holding `holdOn` is answered only once
 * the reply is stopped; `holding` settles when such a reply has begun.
 */
async function brainCalling(
  notes: readonly Note[] | ((prompt: string) => readonly Note[]),
  earlier: readonly { type: "user"; text: string }[] = [],
  holdOn?: string,
): Promise<{
  brain: Brain;
  memory: MemoryStore;
  replies: string[];
  holding: Promise<void>;
}> {
  const dir = await tempDir();
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const memory = new MemoryStore(join(dir, "memory.json"));
  await memory.load();
  const replies: string[] = [];
  const history: unknown[] = [];
  let began: () => void = () => undefined;
  const holding = new Promise<void>((resolve) => {
    began = resolve;
  });
  const engine = {
    getHistory: () => [...earlier, ...history],
    setHistory: (items: unknown[]) => {
      history.length = 0;
      history.push(...items);
    },
    renew: () => undefined,
    modelChoice: () => "auto",
    modelLabel: () => "mock-local",
    isLoaded: () => true,
    load: async () => undefined,
    unload: async () => undefined,
    dispose: async () => undefined,
    countTokens: () => 16,
    brainInfo: async () => ({ label: "mock-local" }),
    routeSummary: () => ({ activeTaskId: "default", binding: null, offline: null }),
    meter: () => ({
      held: 16,
      used: 16,
      budget: 8192,
      kind: "local",
      provider: "local-llama",
      offline: null,
    }),
    session: async () => ({
      prompt: async (
        text: string,
        opts: {
          functions?: ChatSessionModelFunctions;
          onTextChunk?: (c: string) => void;
          signal?: AbortSignal;
        },
      ) => {
        if (holdOn !== undefined && text.includes(holdOn)) {
          opts.onTextChunk?.("Got it, I");
          const { signal } = opts;
          if (signal && !signal.aborted) {
            await new Promise<void>((resolve) => {
              signal.addEventListener("abort", () => resolve(), { once: true });
              began();
            });
          }
          return "Got it, I";
        }
        const remember = opts.functions?.[TOOLS.remember];
        for (const note of typeof notes === "function" ? notes(text) : notes) {
          replies.push(String(await remember?.handler(note as never)));
        }
        const out = "Okay.";
        opts.onTextChunk?.(out);
        return out;
      },
      decide: async () => ({ claimed: { value: 0 } }),
    }),
    anchor: async () => undefined,
    wordBias: () => null,
    refresh: () => undefined,
    restingNow: () => undefined,
    hooks: () => null,
  } as unknown as LocalEngine;
  const environment: EnvironmentFacts = {
    userName: "tester",
    home: dir,
    workspace: dir,
    osName: "Linux",
    desktop: "none",
    commands: new Set(),
  };
  const brain = new Brain({
    config,
    memory,
    environment,
    engine,
    historyFile: join(dir, "conversation.json"),
    emit: (event) => {
      if (event.type === "permission") brain.answerPermission(event.request.id, "allow");
    },
  });
  return { brain, memory, replies, holding };
}

describe("a refused note stays refused when she tries again in the same turn", () => {
  it("the same note with a number he never said is refused both times", async () => {
    const note = { kind: "fact", text: "Captain has 4 monitors" };
    const { brain, memory, replies } = await brainCalling([note, note]);
    try {
      expect(brain.send("remember how many monitors I have, it's a lot")).toBe(true);
      await brain.whenIdle();
      expect(replies).toHaveLength(2);
      expect(replies[0]).toMatch(REFUSED);
      expect(replies[1]).toMatch(REFUSED);
      expect(memory.allHistory().some((m) => m.text.includes("4 monitors"))).toBe(false);
    } finally {
      await brain.dispose();
    }
  });

  it("the same ungrounded note stays her reading when she tries again", async () => {
    const note = { kind: "preference", text: "Captain prefers dark roast coffee" };
    const { brain, memory, replies } = await brainCalling([note, note]);
    try {
      expect(brain.send("hmm")).toBe(true);
      await brain.whenIdle();
      expect(replies).toHaveLength(2);
      expect(replies[0]?.startsWith("Saved")).toBe(true);
      expect(replies[1]?.startsWith("Already knew that; refreshed")).toBe(true);
      const saved = memory.allHistory().filter((m) => m.text.includes("dark roast"));
      expect(saved.map((m) => m.provenanceClass)).toEqual(["agent_inferred"]);
    } finally {
      await brain.dispose();
    }
  });
});

/** The real remember tool on a small host: the turn, and his part of it, are chosen. */
async function rememberWith(opts: {
  /** All the turn's evidence: his words and what tools said. */
  turn: string;
  /** His words alone: his message and his last few. */
  his: string;
  /** His recent messages, oldest first, as the classifier reads them. */
  ownerWords?: readonly string[];
}): Promise<{
  memory: MemoryStore;
  call: (input: Record<string, unknown>) => Promise<string>;
}> {
  const dir = await tempDir();
  const memory = new MemoryStore(join(dir, "memory.json"));
  await memory.load();
  const host = {
    policy: () => ({ workspace: dir, home: dir }),
    memory,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    audit: () => undefined,
    ran: () => undefined,
    ask: () => Promise.resolve(true),
    step: () => 1,
    turnEvidenceText: () => opts.turn,
    turnOwnerText: () => opts.his,
    ownerWords: () => [...(opts.ownerWords ?? [])],
  } as unknown as ToolHost;
  const tool = createTools(host)[TOOLS.remember] as unknown as {
    handler: (p: unknown) => Promise<string>;
  };
  return { memory, call: (input) => tool.handler(input) };
}

describe("only his words can ask her to remember", () => {
  const COFFEE = "Captain prefers dark roast coffee";

  it("'note' in what a tool said is not his ask", async () => {
    // His older words would make the note his; this turn does not ground it, and only an ask
    // of his would keep it from being her reading.
    const ownerWords = ["I prefer dark roast coffee", "hmm"];
    expect(
      classifyNoteProvenance({
        noteText: COFFEE,
        ownerMessages: ownerWords,
        addressTerms: addressTermsFor("Captain"),
      }),
    ).toBe("owner_direct");
    const { memory, call } = await rememberWith({
      turn: "hmm\nCalendar: please note the standup moved to Friday",
      his: "hmm",
      ownerWords,
    });
    const reply = await call({ kind: "preference", text: COFFEE });
    expect(reply.startsWith("Saved")).toBe(true);
    expect(memory.all().find((m) => m.text === COFFEE)?.provenanceClass).toBe("agent_inferred");
  });

  it("his own 'remember' still is", async () => {
    const ownerWords = ["I prefer dark roast coffee", "remember that"];
    const { memory, call } = await rememberWith({
      turn: "remember that",
      his: "remember that",
      ownerWords,
    });
    const reply = await call({ kind: "preference", text: COFFEE });
    expect(reply.startsWith("Saved")).toBe(true);
    expect(memory.all().find((m) => m.text === COFFEE)?.provenanceClass).toBe("owner_direct");
  });
});

describe("only a note the save would refresh counts as already stored", () => {
  it("a note he corrected away does not let its number through again", async () => {
    const { memory, call } = await rememberWith({ turn: "hmm", his: "hmm" });
    await memory.save({
      kind: "fact",
      text: "Captain has 4 monitors",
      source: "explicit",
      validUntil: "2026-01-01T00:00:00.000Z",
    });
    const reply = await call({ kind: "fact", text: "Captain has 4 monitors" });
    expect(reply).toMatch(REFUSED);
    expect(memory.all()).toHaveLength(0);
  });

  it("a note of another kind does not either", async () => {
    const { memory, call } = await rememberWith({ turn: "hmm", his: "hmm" });
    await memory.save({ kind: "profile", text: "Captain has 4 monitors", source: "explicit" });
    const reply = await call({ kind: "fact", text: "Captain has 4 monitors" });
    expect(reply).toMatch(REFUSED);
    expect(memory.all()).toHaveLength(1);
  });

  it("the same note with different punctuation is refreshed", async () => {
    const { memory, call } = await rememberWith({ turn: "hmm", his: "hmm" });
    await memory.save({ kind: "fact", text: "Captain has 4 monitors", source: "explicit" });
    const reply = await call({ kind: "fact", text: "Captain has 4 monitors." });
    expect(reply.startsWith("Already knew that; refreshed")).toBe(true);
    expect(memory.all()).toHaveLength(1);
  });
});

describe("what the app put beside his messages is not his ask", () => {
  const ESPRESSO = { kind: "preference", text: "Captain prefers morning espresso" };

  it("a reminder the ship told, with 'remember' in it, is not his ask", async () => {
    const { brain, memory, replies } = await brainCalling((prompt) =>
      prompt.includes("thanks") ? [ESPRESSO] : [],
    );
    try {
      for (const said of ["I prefer morning espresso", "ok", "sure", "fine"]) {
        expect(brain.send(said)).toBe(true);
        await brain.whenIdle();
      }
      brain.announce('A reminder is due: "Remember to take the bins out"');
      await brain.whenIdle();
      expect(brain.send("thanks")).toBe(true);
      await brain.whenIdle();
      expect(replies).toHaveLength(1);
      expect(replies[0]?.startsWith("Saved")).toBe(true);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "agent_inferred",
      );
    } finally {
      await brain.dispose();
    }
  });

  it("a queued job's task, written by a mission or workflow, is not his ask", async () => {
    const { brain, memory, replies } = await brainCalling((prompt) =>
      prompt.includes("remember what I like") ? [ESPRESSO] : [],
    );
    try {
      for (const said of ["I prefer morning espresso", "ok", "sure", "fine"]) {
        expect(brain.send(said)).toBe(true);
        await brain.whenIdle();
      }
      expect(brain.send("remember what I like", { taskId: "queue:job-1" })).toBe(true);
      await brain.whenIdle();
      expect(replies[0]?.startsWith("Saved")).toBe(true);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "agent_inferred",
      );
    } finally {
      await brain.dispose();
    }
  });

  it("a job he typed asks, though he said its words before the window", async () => {
    const ASK = "remember what I like";
    let asked = 0;
    const { brain, memory, replies } = await brainCalling((prompt) => {
      if (!prompt.includes(ASK)) return [];
      asked += 1;
      return asked === 2 ? [ESPRESSO] : [];
    });
    try {
      for (const said of ["I prefer morning espresso", ASK, "ok", "sure", "fine"]) {
        expect(brain.send(said)).toBe(true);
        await brain.whenIdle();
      }
      brain.noteJobWords("job-1", ASK);
      expect(brain.send(ASK, { taskId: "queue:job-1" })).toBe(true);
      await brain.whenIdle();
      expect(replies).toHaveLength(1);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "owner_direct",
      );
    } finally {
      await brain.dispose();
    }
  });

  /** Five turns of his: his preference, three short replies, then `last`; a note on the last. */
  async function afterHisPreference(last: string) {
    const made = await brainCalling((prompt) => (prompt.includes(last) ? [ESPRESSO] : []));
    for (const said of ["I prefer morning espresso", "ok", "sure", "fine", last]) {
      expect(made.brain.send(said)).toBe(true);
      await made.brain.whenIdle();
    }
    return made;
  }

  it("his own 'remember' keeps a note his older words carry as his", async () => {
    const { brain, memory, replies } = await afterHisPreference("remember that");
    try {
      expect(replies).toHaveLength(1);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "owner_direct",
      );
    } finally {
      await brain.dispose();
    }
  });

  it("'Remember' in an element he pointed at is not his ask", async () => {
    const { brain, memory, replies } = await afterHisPreference(
      'thanks\n<pointed_element role="text">Remember to buy milk</pointed_element>',
    );
    try {
      expect(replies).toHaveLength(1);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "agent_inferred",
      );
    } finally {
      await brain.dispose();
    }
  });

  it("a 'remember' he took back is no longer his ask", async () => {
    const made = await brainCalling((prompt) => (prompt.includes("anyway") ? [ESPRESSO] : []));
    const { brain, memory, replies } = made;
    try {
      for (const said of ["I prefer morning espresso", "ok", "sure", "fine", "remember that"]) {
        expect(brain.send(said)).toBe(true);
        await brain.whenIdle();
      }
      expect((await brain.forgetLastTurn()).removed).toBe(true);
      expect(brain.send("anyway")).toBe(true);
      await brain.whenIdle();
      expect(replies).toHaveLength(1);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "agent_inferred",
      );
    } finally {
      await brain.dispose();
    }
  });

  it("a 'remember' he stopped and took back is no longer his ask", async () => {
    const { brain, memory, replies, holding } = await brainCalling(
      (prompt) => (prompt.includes("anyway") ? [ESPRESSO] : []),
      [],
      "remember that",
    );
    try {
      for (const said of ["I prefer morning espresso", "ok", "sure", "fine"]) {
        expect(brain.send(said)).toBe(true);
        await brain.whenIdle();
      }
      expect(brain.send("remember that")).toBe(true);
      await holding;
      // Forget stops the reply first, so the turn it takes back never finished.
      expect((await brain.forgetLastTurn()).removed).toBe(true);
      expect(brain.send("anyway")).toBe(true);
      await brain.whenIdle();
      expect(replies).toHaveLength(1);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "agent_inferred",
      );
    } finally {
      await brain.dispose();
    }
  });

  it("a dry run after his 'remember' does not keep it from being taken back", async () => {
    const { brain, memory, replies } = await brainCalling((prompt) =>
      prompt.includes("anyway") ? [ESPRESSO] : [],
    );
    try {
      for (const said of ["I prefer morning espresso", "ok", "sure", "remember that"]) {
        expect(brain.send(said)).toBe(true);
        await brain.whenIdle();
      }
      expect(brain.send("what would you do", { dryRun: true })).toBe(true);
      await brain.whenIdle();
      expect((await brain.forgetLastTurn()).removed).toBe(true);
      expect(brain.send("anyway")).toBe(true);
      await brain.whenIdle();
      expect(replies).toHaveLength(1);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "agent_inferred",
      );
    } finally {
      await brain.dispose();
    }
  });

  it("a 'remember' in a dry run the conversation does not keep is not his ask after it", async () => {
    const { brain, memory, replies } = await brainCalling((prompt) =>
      prompt.includes("anyway") ? [ESPRESSO] : [],
    );
    try {
      for (const said of ["I prefer morning espresso", "ok", "sure"]) {
        expect(brain.send(said)).toBe(true);
        await brain.whenIdle();
      }
      expect(brain.send("remember that", { dryRun: true })).toBe(true);
      await brain.whenIdle();
      expect(brain.send("anyway")).toBe(true);
      await brain.whenIdle();
      expect(replies).toHaveLength(1);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "agent_inferred",
      );
    } finally {
      await brain.dispose();
    }
  });

  /** His preference and his "remember that", `chimes` events, then his "anyway" with a note. */
  async function eventsAfterHisAsk(chimes: number) {
    const made = await brainCalling((prompt) => (prompt.includes("anyway") ? [ESPRESSO] : []));
    for (const said of ["I prefer morning espresso", "ok", "sure", "remember that"]) {
      expect(made.brain.send(said)).toBe(true);
      await made.brain.whenIdle();
    }
    for (let chime = 1; chime <= chimes; chime += 1) {
      made.brain.announce(`chime ${chime} rang`);
      await made.brain.whenIdle();
    }
    expect(made.brain.send("anyway")).toBe(true);
    await made.brain.whenIdle();
    return made;
  }

  it("his 'remember' three turns back still asks", async () => {
    const { brain, memory, replies } = await eventsAfterHisAsk(2);
    try {
      expect(replies).toHaveLength(1);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "owner_direct",
      );
    } finally {
      await brain.dispose();
    }
  });

  it("his 'remember' four turns back does not, though the turns between were the ship's", async () => {
    const { brain, memory, replies } = await eventsAfterHisAsk(3);
    try {
      expect(replies).toHaveLength(1);
      expect(memory.all().find((m) => m.text === ESPRESSO.text)?.provenanceClass).toBe(
        "agent_inferred",
      );
    } finally {
      await brain.dispose();
    }
  });
});

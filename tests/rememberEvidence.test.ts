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
import { TOOLS } from "../src/core/permissions.ts";

// #165's write-time check on `remember` reads the turn: his words, and what tools said. Her own
// words are not evidence for her note: not a call she made, not what remember answered her.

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
 * A brain whose model calls remember with each of `notes` in turn and records the replies.
 * `earlier` is the conversation before the turn, as the engine holds it.
 */
async function brainCalling(
  notes: readonly Note[],
  earlier: readonly { type: "user"; text: string }[] = [],
): Promise<{
  brain: Brain;
  memory: MemoryStore;
  replies: string[];
}> {
  const dir = await tempDir();
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  const memory = new MemoryStore(join(dir, "memory.json"));
  await memory.load();
  const replies: string[] = [];
  const history: unknown[] = [];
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
        _text: string,
        opts: { functions?: ChatSessionModelFunctions; onTextChunk?: (c: string) => void },
      ) => {
        const remember = opts.functions?.[TOOLS.remember];
        for (const note of notes) {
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
  return { brain, memory, replies };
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

  it("the same ungrounded note is refused both times", async () => {
    const note = { kind: "preference", text: "Captain prefers dark roast coffee" };
    const { brain, memory, replies } = await brainCalling([note, note]);
    try {
      expect(brain.send("hmm")).toBe(true);
      await brain.whenIdle();
      expect(replies).toHaveLength(2);
      expect(replies[0]).toMatch(REFUSED);
      expect(replies[1]).toMatch(REFUSED);
      expect(memory.allHistory().some((m) => m.text.includes("dark roast"))).toBe(false);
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
  } as unknown as ToolHost;
  const tool = createTools(host)[TOOLS.remember] as unknown as {
    handler: (p: unknown) => Promise<string>;
  };
  return { memory, call: (input) => tool.handler(input) };
}

describe("only his words can ask her to remember", () => {
  it("'note' in what a tool said is not his ask", async () => {
    const { memory, call } = await rememberWith({
      turn: "hmm\nCalendar: please note the standup moved to Friday",
      his: "hmm",
    });
    const reply = await call({ kind: "preference", text: "Captain prefers dark roast coffee" });
    expect(reply).toMatch(REFUSED);
    expect(memory.allHistory()).toHaveLength(0);
  });

  it("his own 'remember' still is", async () => {
    const said = "remember what I like in the morning";
    const { memory, call } = await rememberWith({ turn: said, his: said });
    const reply = await call({ kind: "preference", text: "Captain prefers dark roast coffee" });
    expect(reply.startsWith("Saved")).toBe(true);
    expect(memory.all()).toHaveLength(1);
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
    const { brain, memory, replies } = await brainCalling(
      [ESPRESSO],
      [{ type: "user", text: '[event] A reminder is due: "Remember to take the bins out"' }],
    );
    try {
      expect(brain.send("thanks")).toBe(true);
      await brain.whenIdle();
      expect(replies[0]).toMatch(REFUSED);
      expect(memory.allHistory()).toHaveLength(0);
    } finally {
      await brain.dispose();
    }
  });

  it("her notes after his message, with 'remember' in them, are not his ask", async () => {
    const { brain, memory, replies } = await brainCalling(
      [ESPRESSO],
      [
        {
          type: "user",
          text: "what's up\n\n[your notes]\n- Captain asked me to remember his sister's birthday",
        },
      ],
    );
    try {
      expect(brain.send("thanks")).toBe(true);
      await brain.whenIdle();
      expect(replies[0]).toMatch(REFUSED);
      expect(memory.allHistory()).toHaveLength(0);
    } finally {
      await brain.dispose();
    }
  });

  it("a queued job's task, written by a mission or workflow, is not his ask", async () => {
    const { brain, memory, replies } = await brainCalling([ESPRESSO]);
    try {
      expect(brain.send("remember what I like", { taskId: "queue:job-1" })).toBe(true);
      await brain.whenIdle();
      expect(replies[0]).toMatch(REFUSED);
      expect(memory.allHistory()).toHaveLength(0);
    } finally {
      await brain.dispose();
    }
  });

  it("his own 'remember' before the clock line still is", async () => {
    const { brain, memory, replies } = await brainCalling(
      [ESPRESSO],
      [{ type: "user", text: "remember what I like in the morning\n\n[ship's clock] 09:12" }],
    );
    try {
      expect(brain.send("thanks")).toBe(true);
      await brain.whenIdle();
      expect(replies[0]?.startsWith("Saved")).toBe(true);
      expect(memory.all()).toHaveLength(1);
    } finally {
      await brain.dispose();
    }
  });
});

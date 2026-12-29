/**
 * Reading a conversation ahead. When it was made smaller between two replies it is written anew
 * from the start, and the server has to read it again: while he is idle, not when he writes.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NotesUnderWay, SHORTEN_INSTRUCTIONS, summaryItems } from "../src/core/compaction.ts";
import { makeRoomInHistoryHelper } from "../src/core/brain/brainPromptAssembly.ts";
import type {
  ManagedLlamaServerBackend,
  ManagedLlamaSessionPromptOptions,
} from "../src/core/llamaServerBackend.ts";
import type { McpHub } from "../src/core/mcpClient.ts";
import type { ChatSessionLike } from "../src/core/openaiBackend.ts";
import { WorkflowRecorder } from "../src/core/workflowRecorder.ts";
import { WorkflowRunner } from "../src/core/workflowRunner.ts";
import { brainOnServer, withMoreTools, type BrainOnServer } from "./helpers/brainOnServer.ts";
import { serveManaged, type SentChat, type ServerStandIn } from "./helpers/managedServerStandIn.ts";

const functions = {
  read_file: {
    description: "Reads a file.",
    params: { type: "object", properties: { path: { type: "string" } } },
    handler: () => "text",
  },
} as unknown as NonNullable<ManagedLlamaSessionPromptOptions["functions"]>;

const thinking = { budgets: { thoughtTokens: 256 } } as ManagedLlamaSessionPromptOptions;

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function serve(options?: Parameters<typeof serveManaged>[0]): Promise<ServerStandIn> {
  const server = await serveManaged(options);
  cleanups.push(server.close);
  return server;
}

const chat = (backend: ManagedLlamaServerBackend, modelId = "Qwen3.5-9B-Q4_K_M"): ChatSessionLike =>
  backend.createSession({ taskId: "chat", modelId, systemPrompt: "You are Astra." });

/** The parts of a request its beginning is written from. */
const start = ({ id_slot, tools, messages }: SentChat) => ({
  id_slot,
  tools,
  before: messages.slice(0, -1),
});

/** Says three things, and has the first two put in one line, as a summary does. */
async function talkedAndShortened(
  session: ChatSessionLike,
  options: ManagedLlamaSessionPromptOptions,
): Promise<void> {
  for (const words of ["hello", "how are you?", "why?"]) await session.prompt(words, options);
  const [system, ...talk] = session.getChatHistory();
  const earlier: ChatHistoryItem[] = [
    { type: "user", text: "[earlier] He said hello." },
    { type: "model", response: ["(carrying on from there)"] },
  ];
  session.setChatHistory([...(system ? [system] : []), ...earlier, ...talk.slice(-2)]);
}

describe("reading the conversation ahead", () => {
  it("sends just what his next message goes on from, and asks for no reply", async () => {
    const { backend, sent } = await serve();
    const session = chat(backend);
    await talkedAndShortened(session, { functions });
    const history = session.getChatHistory();
    sent.splice(0, 2);
    expect(await session.readAhead?.()).toBe(true);
    const ahead = sent[1];
    expect(ahead?.max_tokens).toBe(1);
    expect(ahead?.tool_choice).toBe("none");
    expect(session.getChatHistory()).toEqual(history);
    await session.prompt("and now?", { functions });
    expect(ahead && start(ahead)).toEqual(sent[2] && start(sent[2]));
  });

  it("reads in the slot his messages go to, whatever the model", async () => {
    const modelId = "Qwen4-35B-A3B-IQ4_XS";
    const { backend, sent } = await serve({ modelId });
    const session = chat(backend, modelId);
    await talkedAndShortened(session, { ...thinking, functions });
    await session.readAhead?.();
    await session.prompt("and why that?", { ...thinking, functions });
    expect(sent.map((body) => body.id_slot)).toEqual([1, 1, 1, 1, 1]);
    expect(sent[3] && start(sent[3])).toEqual(sent[4] && start(sent[4]));
  });

  it("asks for nothing when the server has read it all with his last message", async () => {
    const { backend, sent } = await serve();
    const session = chat(backend);
    await session.prompt("hello", { functions });
    expect(await session.readAhead?.()).toBe(true);
    await session.prompt("how are you?", { functions });
    expect(await session.readAhead?.()).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("cuts a conversation that is getting too long before his message comes, and there", async () => {
    // A token to a word: her instructions take 12,000 of 16,384, and the reply is kept 2,129.
    const words = (body: Pick<SentChat, "messages">): number =>
      body.messages.reduce((sum, m) => sum + 5 + String(m.content ?? "").split(/\s+/).length, 0);
    const { backend, sent, refused } = await serve({
      count: words,
      countText: (text) => text.split(/\s+/).length,
      answer: () => ({ message: { content: "It is so. ".repeat(40) } }),
    });
    const session = backend.createSession({
      taskId: "chat",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are Astra ".repeat(4_000).trim(),
    });
    let read = 0;
    let startedOver = 0;
    for (let n = 0; n < 30; n += 1) {
      const from = sent.length;
      await session.prompt(`Question ${n}? ${"word ".repeat(80)}`, { functions });
      const before = sent[from - 1];
      const now = sent[from];
      if (before?.max_tokens === 1) {
        read += 1;
        expect(now && start(now)).toEqual(start(before));
      } else if (before && now) {
        const kept = now.messages.slice(0, before.messages.length);
        if (JSON.stringify(kept) !== JSON.stringify(before.messages)) startedOver += 1;
      }
      await session.readAhead?.();
    }
    expect(refused).toEqual([]);
    expect(Math.max(...sent.map(words))).toBeLessThanOrEqual(16_384 - 2_129);
    expect(startedOver).toBe(0);
    expect(read).toBeGreaterThan(1);
    expect(read).toBeLessThan(12);
  });

  it("has nothing to read before he has said anything", async () => {
    const { backend, sent } = await serve();
    expect(await chat(backend).readAhead?.()).toBe(false);
    expect(sent).toEqual([]);
  });

  it.each(["hands off", "a game", "the server put away"])("does nothing with %s", async (why) => {
    let off = false;
    let game = false;
    const { backend, sent, starts } = await serve({
      server: { isHandsOff: () => off, gpuBusy: () => game },
    });
    const session = chat(backend);
    await talkedAndShortened(session, { functions });
    if (why === "hands off") off = true;
    else if (why === "a game") game = true;
    else await backend.stop();
    expect(await session.readAhead?.()).toBe(false);
    expect(sent).toHaveLength(3);
    expect(starts()).toBe(1);
  });

  it("does nothing while a reply is written, and gives way to his message", async () => {
    let answer: () => void = () => undefined;
    let given: AbortSignal | undefined;
    const { backend, sent } = await serve({
      before: async (body, signal) => {
        if (body.max_tokens !== 1) return;
        given = signal;
        await new Promise<void>((resolve, reject) => {
          answer = resolve;
          signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
        });
      },
    });
    const session = chat(backend);
    await talkedAndShortened(session, { functions });
    backend.beginActiveTurn("chat");
    expect(await session.readAhead?.()).toBe(false);
    backend.endActiveTurn("chat");
    expect(sent).toHaveLength(3);

    const ahead = session.readAhead?.();
    while (given === undefined) await new Promise((resolve) => setTimeout(resolve, 1));
    await session.prompt("one more thing", { functions });
    expect(given.aborted).toBe(true);
    expect(await ahead).toBe(false);
    answer();
  });
});

/** A server of his with one tool, which every message offers if `alwaysOffer`. */
const mcpServer = (alwaysOffer: boolean): McpHub =>
  new Proxy(
    {
      listPrefixedTools: () => [
        {
          fullName: "mcp:tea:brew",
          serverId: "tea",
          tool: { name: "brew", description: "Brews tea.", inputSchema: { type: "object" } },
        },
      ],
      getClient: () => ({ config: { name: "Tea", alwaysOffer } }),
      isReadOnlyTool: () => false,
      getPinnedToolSha256: () => null,
    } as Record<string, unknown>,
    { get: (hub, key: string) => hub[key] ?? (() => undefined) },
  ) as unknown as McpHub;

async function onServer(options?: Parameters<typeof brainOnServer>[0]): Promise<BrainOnServer> {
  const here = await brainOnServer(options);
  cleanups.push(here.close);
  return here;
}

const manyTools = {
  config: { deferredToolCatalog: "on" as const },
  deps: { lab: { tools: withMoreTools(40) } },
};

const saved: ChatHistoryItem[] = [
  { type: "user", text: "Good evening." },
  { type: "model", response: ["Good evening, Captain."] },
];

describe("reading the start of a message that is about to come", () => {
  it.each<[string, Parameters<typeof onServer>[0]]>([
    ["the first of all", {}],
    ["the first since she was started", { saved }],
    ["one that only some tools are offered to", { config: { fittingTools: true } }],
    ["one with a server of his connected", { deps: { mcp: mcpServer(false) } }],
    ["one that always gets a tool of his server", { deps: { mcp: mcpServer(true) } }],
    ["one with many tools held back", manyTools],
    ["one to a model that thinks in the other slot", { modelId: "Qwen4-35B-A3B-IQ4_XS" }],
  ])("reads all of it but his words: %s", async (_, options) => {
    const { backend, sent, say } = await onServer(options);
    expect((await backend.prewarmSlot0Prefix()).warmed).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ max_tokens: 1, tool_choice: "none" });
    await say("How was your day?");
    expect(sent[1]?.messages.at(-1)?.content).toContain("How was your day?");
    expect(sent[1]?.tools?.length).toBeGreaterThan(5);
    const held = sent[1]?.tools?.some((tool) => tool.function.name === "tool_search");
    expect(held).toBe(options === manyTools);
    expect(sent[0] && start(sent[0])).toEqual(sent[1] && start(sent[1]));
  });

  it("offers a tool of his server only where his message would get it", async () => {
    const names = async (alwaysOffer: boolean) => {
      const { backend, sent } = await onServer({ deps: { mcp: mcpServer(alwaysOffer) } });
      await backend.prewarmSlot0Prefix();
      return sent[0]?.tools?.map((tool) => tool.function.name) ?? [];
    };
    expect((await names(false)).filter((name) => name.includes("brew"))).toEqual([]);
    expect((await names(true)).filter((name) => name.includes("brew"))).toHaveLength(1);
  });

  it("does nothing while the server holds the conversation, and reads it all in a new one", async () => {
    const { backend, sent, say, starts } = await onServer();
    await say("How was your day?");
    expect((await backend.prewarmSlot0Prefix()).skippedReason).toBe("holds-conversation");
    expect(sent).toHaveLength(1);

    await backend.stop();
    await backend.prewarmSlot0Prefix();
    expect(starts()).toBe(2);
    expect(sent[1]?.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    await say("And now?");
    expect(sent[1] && start(sent[1])).toEqual(sent[2] && start(sent[2]));
  });

  it("reads it again once, when a request of another kind took its place", async () => {
    const { backend, sent } = await onServer({ server: { cacheRamMb: 0 } });
    await backend.prewarmSlot0Prefix();
    expect((await backend.prewarmSlot0Prefix()).skippedReason).toBe("already-warm");
    expect(sent).toHaveLength(1);
    await backend.complete({
      messages: [{ role: "user", content: "A long page. ".repeat(2_400) }],
      maxTokens: 900,
    } as unknown as Parameters<typeof backend.complete>[0]);
    expect((await backend.prewarmSlot0Prefix()).skippedReason).toBeUndefined();
    expect(sent.map((body) => body.max_tokens)).toEqual([1, 900, 1]);
  });

  it("chooses nothing for her: her next message is routed as if nothing had been read", async () => {
    const { backend, brain } = await onServer({
      config: { fittingTools: true },
      deps: { mcp: mcpServer(true) },
    });
    const chosen = () => [
      brain.pickedOut,
      brain.pickedFor,
      brain.savedTaskPicks,
      brain.pinnedBuiltinOrder,
      brain.offeredNow,
    ];
    const before = structuredClone(chosen());
    await backend.prewarmSlot0Prefix();
    expect(chosen()).toEqual(before);
  });

  it("stays within the context when the saved conversation is a long one", async () => {
    const long = Array.from({ length: 60 }, () => [
      { type: "user" as const, text: "And what about that one? ".repeat(20) },
      { type: "model" as const, response: ["It is much like the other. ".repeat(20)] },
    ]).flat();
    const { backend, sent, say } = await onServer({ saved: long });
    await backend.prewarmSlot0Prefix();
    // What her instructions and tools come to is known once they are read, and then where to cut.
    expect(sent.map((body) => body.messages.length > 2)).toEqual([false, true]);
    expect(sent[1]?.messages.length).toBeLessThan(long.length / 2);
    expect(sent[1]?.messages.at(-2)?.content).toContain("It is much like the other.");
    await say("How was your day?");
    expect(sent[1] && start(sent[1])).toEqual(sent[2] && start(sent[2]));
  });
});

describe("reading ahead when his next message will be offered other tools", () => {
  const named = (body: SentChat | undefined): string[] =>
    body?.tools?.map((tool) => tool.function.name) ?? [];
  const lookedInAFile = {
    tool: "read_file",
    args: { path: "/home/captain/notes.txt" },
    ok: true,
    asked: false,
    before: { outsideText: false, visual: false, audio: false, contextPulse: false, mcp: false },
    after: { outsideText: false, visual: false, audio: false, contextPulse: false, mcp: false },
  };
  /** Says hello and one thing more, during which `meanwhile` happens; then she rests. */
  async function talkedThenRested(
    options: Parameters<typeof onServer>[0],
    meanwhile: (brain: BrainOnServer["brain"]) => void,
  ): Promise<BrainOnServer> {
    let replies = 0;
    const dataDir = await mkdtemp(join(tmpdir(), "astra-read-ahead-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
    const recorder = new WorkflowRecorder({ dataDir });
    const runner = new WorkflowRunner({ dataDir, workspaceDir: dataDir, home: dataDir });
    const here: BrainOnServer = await onServer({
      ...options,
      deps: { workflowRecorder: () => recorder, workflowRunner: () => runner },
      idleWork: true,
      server: {
        answer: () => {
          if ((replies += 1) === 2) meanwhile(here.brain);
          return {};
        },
      },
    });
    await here.say("hello");
    await here.say("have a look at my notes");
    expect(here.sent.filter((body) => body.max_tokens > 1)).toHaveLength(2);
    return here;
  }
  const readAheadOf = ({ sent }: BrainOnServer): Promise<SentChat> =>
    vi.waitFor(() => {
      const last = sent.at(-1);
      if (last?.max_tokens !== 1) throw new Error("nothing was read ahead");
      return last;
    });

  it.each<[string, Parameters<typeof onServer>[0], (brain: BrainOnServer["brain"]) => void]>([
    [
      "after her second look at something on his machine",
      {},
      (brain) => {
        brain.savedTasks.record(lookedInAFile);
        brain.savedTasks.record(lookedInAFile);
      },
    ],
    [
      "after her offer to save what she did",
      {},
      (brain) => {
        brain.saveOfferPending = true;
      },
    ],
    [
      "with a model that thinks in the other slot",
      { modelId: "Qwen4-35B-A3B-IQ4_XS" },
      (brain) => {
        brain.savedTasks.record(lookedInAFile);
        brain.savedTasks.record(lookedInAFile);
      },
    ],
  ])("reads it with them: %s", async (_, options, meanwhile) => {
    const here = await talkedThenRested(options, meanwhile);
    const ahead = await readAheadOf(here);
    expect(named(here.sent[1])).not.toContain("save_task");
    expect(named(ahead)).toContain("save_task");
    const chosen = () => [here.brain.pickedOut, here.brain.offeredNow, here.brain.saveOfferPending];
    const before = structuredClone(chosen());
    await here.backend.prewarmSlot0Prefix();
    expect(chosen()).toEqual(before);
    await here.say("thank you");
    const next = here.sent.at(-1);
    expect(next?.messages.at(-1)?.content).toContain("thank you");
    expect(next && start(next)).toEqual(start(ahead));
  });

  it("reads nothing when they stay the same", async () => {
    const here = await talkedThenRested({}, () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(here.sent).toHaveLength(2);
    await here.say("thank you");
    expect(here.sent[2]?.tools).toEqual(here.sent[1]?.tools);
  });
});

describe("making room in the conversation", () => {
  const history: ChatHistoryItem[] = Array.from({ length: 12 }, (_, n): ChatHistoryItem[] => [
    { type: "user", text: `Question ${n}: ${"and what about that one? ".repeat(20)}` },
    { type: "model", response: [`Answer ${n}: ${"It is much like the other. ".repeat(20)}`] },
  ]).flat();

  async function makeRoom(
    meter: { held: number; fixed?: number; most?: number },
    { talk = history, notesUnderWay, stopsWhenWritten = false }: { talk?: ChatHistoryItem[]; notesUnderWay?: NotesUnderWay; stopsWhenWritten?: boolean } = {},
  ) {
    const done: string[] = [];
    const asked: string[] = [];
    let kept: ChatHistoryItem[] = talk;
    let stop: AbortSignal | undefined;
    let making: AbortController | null = null;
    await makeRoomInHistoryHelper({
      deps: {
        config: { value: { character: { userAddress: "Captain" } } },
        engine: {
          meter: () => ({ input: 0, output: 0, size: 16_384, kept: 0, ...meter }),
          getHistory: () => kept,
          setHistory: (items: ChatHistoryItem[]) => {
            kept = items;
            done.push("rewritten");
          },
          countTokens: () => null,
          sideQuestion: async (instructions: string) => {
            asked.push(instructions === SHORTEN_INSTRUCTIONS ? "shorten" : "summarise");
            // His next message comes while the last of the notes is written.
            if (stopsWhenWritten && instructions === SHORTEN_INSTRUCTIONS) making?.abort();
            return "Captain asked twelve times about much the same thing.";
          },
          readAhead: async (signal?: AbortSignal) => {
            done.push("read ahead");
            stop = signal;
            making?.abort();
            return true;
          },
        },
      } as unknown as Parameters<typeof makeRoomInHistoryHelper>[0]["deps"],
      activeTaskId: "chat",
      canStart: () => true,
      canCommit: () => true,
      getTurnsBegun: () => 1,
      setMakingRoom: (ctrl) => {
        making = ctrl ?? making;
      },
      notesGiven: new Set(),
      ...(notesUnderWay ? { notesUnderWay } : {}),
      getExchangeTaints: () => [],
      setExchangeTaints: () => undefined,
      getReadOutsideText: () => false,
      getVisualTaint: () => null,
      saveHistory: async () => {
        done.push("saved");
      },
    });
    return { done, asked, kept, stop };
  }

  it("commits the notes that his message had stopped, without writing them anew", async () => {
    const notes = Array.from({ length: 120 }, (_, n) => `He asked about thing number ${n} and heard of it.`).join("\n");
    const talk = [...summaryItems(notes), ...history];
    const notesUnderWay = new NotesUnderWay();
    const meter = { held: 16_000, fixed: 10_376 };
    const first = await makeRoom(meter, { talk, notesUnderWay, stopsWhenWritten: true });
    expect(first.asked).toEqual(["summarise", "shorten"]);
    expect(first.kept).toBe(talk);
    const second = await makeRoom(meter, { talk, notesUnderWay });
    expect(second.asked).toEqual(["shorten"]);
    expect(second.done.slice(0, 2)).toEqual(["rewritten", "saved"]);
    expect(notesUnderWay.begunIn(talk)).toBeNull();
  });

  it("has the rewritten conversation read at once, until he writes", async () => {
    const { done, kept, stop } = await makeRoom({ held: 14_000, fixed: 10_376 });
    expect(done).toEqual(["rewritten", "saved", "read ahead"]);
    expect(kept.length).toBeLessThan(history.length);
    // A turn that begins aborts what `setMakingRoom` was given.
    expect(stop?.aborted).toBe(true);
  });

  it("goes by what the server counted, and leaves alone what has room", async () => {
    // Left as it is, it is still looked at for a cut that his next message would need.
    expect((await makeRoom({ held: 12_400, fixed: 10_376 })).done).toEqual(["read ahead"]);
    // Without its count the same conversation is estimated at a good 3,500 tokens.
    expect((await makeRoom({ held: 14_000 })).done).toContain("rewritten");
    // A request may take so little that a summary would be cut off again.
    const tight = { held: 14_000, fixed: 10_376, most: 11_000 };
    expect((await makeRoom(tight)).done).toEqual(["read ahead"]);
  });
});

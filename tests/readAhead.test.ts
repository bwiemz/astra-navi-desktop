/**
 * Reading a conversation ahead. When it was made smaller between two replies it is written anew
 * from the start, and the server has to read it again: while he is idle, not when he writes.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import type { Brain, BrainDeps } from "../src/core/brain.ts";
import {
  makeRoomInHistoryHelper,
} from "../src/core/brain/brainPromptAssembly.ts";
import type {
  ManagedLlamaServerBackend,
  ManagedLlamaSessionPromptOptions,
} from "../src/core/llamaServerBackend.ts";
import type { McpHub } from "../src/core/mcpClient.ts";
import type { ChatSessionLike } from "../src/core/openaiBackend.ts";
import { serveManaged, type SentChat, type ServerStandIn } from "./helpers/managedServerStandIn.ts";
import { scriptedBrain } from "./helpers/scriptedBrain.ts";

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

describe("reading the conversation ahead", () => {
  it("sends just what his next message goes on from, and asks for no reply", async () => {
    const { backend, sent } = await serve();
    const session = chat(backend);
    await session.prompt("hello", { functions });
    const history = session.getChatHistory();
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
    await session.prompt("why?", { ...thinking, functions });
    await session.readAhead?.();
    await session.prompt("and why that?", { ...thinking, functions });
    expect(sent.map((body) => body.id_slot)).toEqual([1, 1, 1]);
    expect(sent[1] && start(sent[1])).toEqual(sent[2] && start(sent[2]));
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
    await session.prompt("hello", { functions });
    if (why === "hands off") off = true;
    else if (why === "a game") game = true;
    else await backend.stop();
    expect(await session.readAhead?.()).toBe(false);
    expect(sent).toHaveLength(1);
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
    await session.prompt("hello", { functions });
    backend.beginActiveTurn("chat");
    expect(await session.readAhead?.()).toBe(false);
    backend.endActiveTurn("chat");
    expect(sent).toHaveLength(1);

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

/** Her whole brain on the managed server, whose requests are kept in `sent`. */
async function onServer(
  options: {
    modelId?: string;
    saved?: ChatHistoryItem[];
    deps?: Partial<BrainDeps>;
    cacheRamMb?: number;
    config?: Parameters<Awaited<ReturnType<typeof scriptedBrain>>["config"]["update"]>[0];
  } = {},
): Promise<ServerStandIn & { brain: Brain; say: (words: string) => Promise<void> }> {
  const { modelId = "Qwen3.5-9B-Q4_K_M", saved = [] } = options;
  let brain: Brain | null = null;
  const server = await serve({
    modelId,
    cacheRamMb: options.cacheRamMb,
    server: { slot0PrewarmProvider: async () => (await brain?.buildPrewarmPrefixSpec()) ?? null },
  });
  let session: ChatSessionLike | null = null;
  let instructions = "";
  let kept = saved;
  const dir = await mkdtemp(join(tmpdir(), "astra-read-ahead-"));
  const { config, ...rig } = await scriptedBrain(dir, {
    locality: {
      provider: "local-llama",
      scope: "local-loopback",
      host: "127.0.0.1",
      leavesMachine: false,
      label: "Here",
    },
    engine: {
      session: async (system: string) => {
        if (session) return session;
        instructions = system;
        session = server.backend.createSession({ taskId: "chat", modelId, systemPrompt: system });
        session.setChatHistory([{ type: "system", text: system }, ...kept]);
        return session;
      },
      getHistory: () =>
        session?.getChatHistory().filter((item) => item.type !== "system") ?? kept,
      setHistory: (items: ChatHistoryItem[]) => {
        // Nothing is saved on disk here; what the test says was saved stays.
        if (session) session.setChatHistory([{ type: "system", text: instructions }, ...items]);
        else if (items.length > 0) kept = items;
      },
      startOfNext: () => session?.startOfNext?.() ?? null,
    },
    deps: options.deps,
  });
  if (options.config) await config.update(options.config);
  brain = rig.brain;
  const { brain: made } = rig;
  cleanups.push(async () => {
    await made.dispose();
    await config.whenSaved();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    ...server,
    brain: made,
    say: async (words) => {
      made.send(words);
      await made.whenIdle();
    },
  };
}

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
    ["one with many tools held back", { config: { deferredToolCatalog: "on" } }],
    ["one to a model that thinks in the other slot", { modelId: "Qwen4-35B-A3B-IQ4_XS" }],
  ])("reads all of it but his words: %s", async (_, options) => {
    const { backend, sent, say } = await onServer(options);
    expect((await backend.prewarmSlot0Prefix()).warmed).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ max_tokens: 1, tool_choice: "none" });
    await say("How was your day?");
    expect(sent[1]?.messages.at(-1)?.content).toContain("How was your day?");
    expect(sent[1]?.tools?.length).toBeGreaterThan(5);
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
    const { backend, sent } = await onServer({ cacheRamMb: 0 });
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
    const { backend, sent } = await onServer({ saved: long });
    await backend.prewarmSlot0Prefix();
    expect(sent[0]?.messages.map((message) => message.role)).toEqual(["system", "user"]);
  });
});

describe("making room in the conversation", () => {
  const history: ChatHistoryItem[] = Array.from({ length: 12 }, (_, n): ChatHistoryItem[] => [
    { type: "user", text: `Question ${n}: ${"and what about that one? ".repeat(20)}` },
    { type: "model", response: [`Answer ${n}: ${"It is much like the other. ".repeat(20)}`] },
  ]).flat();

  async function makeRoom(meter: { held: number; fixed?: number }) {
    const done: string[] = [];
    let kept: ChatHistoryItem[] = history;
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
          sideQuestion: async () => "Captain asked twelve times about much the same thing.",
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
      getExchangeTaints: () => [],
      setExchangeTaints: () => undefined,
      getReadOutsideText: () => false,
      getVisualTaint: () => null,
      saveHistory: async () => {
        done.push("saved");
      },
    });
    return { done, kept, stop };
  }

  it("has the rewritten conversation read at once, until he writes", async () => {
    const { done, kept, stop } = await makeRoom({ held: 14_000, fixed: 10_376 });
    expect(done).toEqual(["rewritten", "saved", "read ahead"]);
    expect(kept.length).toBeLessThan(history.length);
    // A turn that begins aborts what `setMakingRoom` was given.
    expect(stop?.aborted).toBe(true);
  });

  it("goes by what the server counted, and leaves alone what has room", async () => {
    expect((await makeRoom({ held: 12_400, fixed: 10_376 })).done).toEqual([]);
    // Without its count the same conversation is estimated at a good 3,500 tokens.
    expect((await makeRoom({ held: 14_000 })).done).toContain("rewritten");
  });
});

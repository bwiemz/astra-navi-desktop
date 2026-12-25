/**
 * Reading a conversation ahead. When it was made smaller between two replies it is written anew
 * from the start, and the server has to read it again: while he is idle, not when he writes.
 */
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import {
  makeRoomInHistoryHelper,
} from "../src/core/brain/brainPromptAssembly.ts";
import type {
  ManagedLlamaServerBackend,
  ManagedLlamaSessionPromptOptions,
} from "../src/core/llamaServerBackend.ts";
import type { ChatSessionLike } from "../src/core/openaiBackend.ts";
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

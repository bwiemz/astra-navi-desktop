/**
 * Which slot of the managed server a request goes to. All slots share one set of cells: a
 * request that does not fit beside his conversation makes the server drop the conversation, and
 * one sent into the conversation's own slot makes it put the conversation away in RAM and bring
 * it back (checked against llama-server v0.9 and build 13500).
 */
import { afterEach, describe, expect, it } from "vitest";
import { estimateTextTokens } from "../src/core/contextFit.ts";
import type {
  ManagedLlamaServerBackend,
  ManagedLlamaSessionPromptOptions,
} from "../src/core/llamaServerBackend.ts";
import { ChatSlot, chatSlotOf } from "../src/core/llamaServerBackend/chatSlot.ts";
import { slotForOther } from "../src/core/llamaServerBackend/otherSlot.ts";
import type { RunningConnection } from "../src/core/llamaServerBackend/types.ts";
import { Slot0ThinkingFlushGuard } from "../src/core/ttcRouter.ts";
import { serveManaged, type SentChat, type ServerStandIn } from "./helpers/managedServerStandIn.ts";

function connection(more: Partial<RunningConnection> = {}): RunningConnection {
  return {
    contextSize: 16_384,
    parallelSlots: 2,
    kvUnified: true,
    cacheRamMb: 4_096,
    ...more,
  } as RunningConnection;
}

/** What a small question and its answer take at most, and what a file of 14 KB and its. */
const SMALL = 210;
const A_FILE = 4_900;
const TOOLS = [{ type: "function", function: { name: "read_file", parameters: {} } }];

/** The beginning of a PNG of this size, as a data URL. */
function pngOf(width: number, height: number): string {
  const header = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000", "hex");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return `data:image/png;base64,${Buffer.concat([header, Buffer.alloc(600)]).toString("base64")}`;
}

describe("the slot for a request that is no part of his conversation", () => {
  const holding = (slotId: number, tokens: number, tools: readonly unknown[] = TOOLS): ChatSlot => {
    const slot = new ChatSlot();
    slot.noteStep({ slotId, tokens, tools, messages: [{ role: "system", content: "S" }] });
    return slot;
  };

  it("is one the conversation is not in", () => {
    const guard = new Slot0ThinkingFlushGuard();
    expect(new ChatSlot().forOther(connection(), guard, SMALL)).toBe(1);
    expect(holding(0, 11_000).forOther(connection(), guard, SMALL)).toBe(1);
    expect(holding(1, 11_000).forOther(connection(), guard, SMALL)).toBe(0);
    const three = connection({ parallelSlots: 3 });
    expect(holding(0, 11_000).forOther(three, guard, SMALL)).toBe(2);
    expect(holding(1, 11_000).forOther(three, guard, SMALL)).toBe(2);
    expect(holding(0, 11_000).forOther(connection({ parallelSlots: 1 }), guard, SMALL)).toBe(0);
  });

  it("is the conversation's own when the server would otherwise have to clear it", () => {
    const guard = new Slot0ThinkingFlushGuard();
    // A 14 KB file beside a full conversation: 12,000 + 4,000 + 900 is more than 16,384.
    expect(holding(0, 12_000).forOther(connection(), guard, A_FILE)).toBe(0);
    expect(holding(1, 12_000).forOther(connection(), guard, A_FILE)).toBe(1);
    // Early in the talk both fit, and so do they with cells of their own.
    expect(holding(0, 10_400).forOther(connection(), guard, A_FILE)).toBe(1);
    expect(
      holding(0, 12_000).forOther(connection({ kvUnified: false }), guard, A_FILE),
    ).toBe(1);
  });

  it("counts all cells the slots share, not only those one of them may use", () => {
    const guard = new Slot0ThinkingFlushGuard();
    const roomy = connection({ sharedCells: 22_528, cacheRamMb: 0 });
    const slot = holding(0, 16_000);
    expect(slot.forOther(roomy, guard, A_FILE)).toBe(1);
    expect(slot.holdsConversation()).toBe(true);
    // More than was planned for: the server clears the conversation, and it is read again.
    expect(slot.forOther(roomy, guard, 6_600)).toBe(1);
    expect(slot.holdsConversation()).toBe(false);
  });

  it("does not use the conversation's slot when the server keeps no prompts in RAM", () => {
    const guard = new Slot0ThinkingFlushGuard();
    const slot = holding(0, 12_000);
    expect(slot.forOther(connection({ cacheRamMb: 0 }), guard, A_FILE)).toBe(1);
    expect(slot.holdsConversation()).toBe(false);
  });

  it("counts a picture for what it takes, not for the size of its data", async () => {
    const beside = async (held: number, url: string): Promise<number> => {
      const conn = connection();
      chatSlotOf(conn).noteStep({ slotId: 0, tokens: held, tools: TOOLS, messages: [] });
      const host = {
        slot0FlushGuard: new Slot0ThinkingFlushGuard(),
        fetchImpl: async () => new Response("", { status: 404 }),
      };
      const content = [
        { type: "text" as const, text: "what is this?" },
        { type: "image_url" as const, image_url: { url } },
      ];
      return slotForOther(host, conn, [{ role: "user", content }], 512);
    };
    const photo = `data:image/jpeg;base64,${"A".repeat(400_000)}`;
    expect(await beside(13_000, photo)).toBe(1);
    expect(await beside(14_600, photo)).toBe(0);
    // A whole 4K screen takes the most a picture can: 4,096 tokens.
    expect(await beside(11_000, pngOf(3_840, 2_160))).toBe(1);
    expect(await beside(12_000, pngOf(3_840, 2_160))).toBe(0);
  });

  it("does not let the cleared slot count against thinking in the conversation's slot", () => {
    const step = (guard: Slot0ThinkingFlushGuard, enableThinking: boolean, cacheN: number): boolean =>
      guard.observeStep({ slotId: 0, enableThinking, cacheN, promptN: 100 });
    const fooled = new Slot0ThinkingFlushGuard();
    step(fooled, false, 11_000);
    expect(step(fooled, true, 0)).toBe(true);

    const told = new Slot0ThinkingFlushGuard();
    step(told, false, 11_000);
    holding(0, 12_000).forOther(connection({ cacheRamMb: 0 }), told, A_FILE);
    expect(step(told, true, 0)).toBe(false);
    expect(told.snapshot().isolatedThinkingActive).toBe(false);

    // A request that left the conversation where it was changes nothing about the verdict.
    const beside = new Slot0ThinkingFlushGuard();
    step(beside, false, 11_000);
    holding(0, 11_000).forOther(connection(), beside, SMALL);
    expect(step(beside, true, 0)).toBe(true);
  });
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function serve(
  modelId: string,
  answer: (body: SentChat) => Record<string, unknown> = () => ({}),
): Promise<ServerStandIn> {
  const server = await serveManaged({ modelId, answer });
  cleanups.push(server.close);
  return server;
}

const functions = {
  read_file: {
    description: "Reads a file.",
    params: { type: "object", properties: { path: { type: "string" } } },
    handler: () => "text",
  },
} as unknown as NonNullable<ManagedLlamaSessionPromptOptions["functions"]>;

const chat = (backend: ManagedLlamaServerBackend, modelId: string) =>
  backend.createSession({ taskId: "chat", modelId, systemPrompt: "You are Astra." });

const oneOff = (backend: ManagedLlamaServerBackend, chars: number) =>
  backend.complete({
    dataClassification: "local-only",
    systemPrompt: "Read this.",
    messages: [{ role: "user", content: "word ".repeat(chars / 5) }],
    maxTokens: 900,
  } as unknown as Parameters<ManagedLlamaServerBackend["complete"]>[0]);

describe("one-off calls beside a conversation", () => {
  it("leave the conversation in its slot, before and after it began", async () => {
    const { backend, sent } = await serve("Qwen3.5-9B-Q4_K_M");
    await oneOff(backend, 400);
    await chat(backend, "Qwen3.5-9B-Q4_K_M").prompt("hello", { functions });
    await oneOff(backend, 400);
    await oneOff(backend, 30_000);
    expect(sent.map((body) => body.id_slot)).toEqual([1, 0, 1, 0]);
  });

  /** The slot of a one-off call beside a conversation of 11,000 tokens, or as many as given. */
  async function slotBeside(
    options: Parameters<typeof serveManaged>[0],
    call: (backend: ManagedLlamaServerBackend) => Promise<unknown>,
    held = 11_000,
  ): Promise<{ slot: number | undefined; asked: string[] }> {
    const asked: string[] = [];
    const count = options?.countText;
    const { backend, sent, close } = await serveManaged({
      ...options,
      count: () => held,
      ...(count
        ? {
            countText: (text) => {
              asked.push(text);
              return count(text);
            },
          }
        : {}),
    });
    cleanups.push(close);
    await chat(backend, "Qwen3.5-9B-Q4_K_M").prompt("hello", { functions });
    asked.length = 0;
    await call(backend);
    return { slot: sent.at(-1)?.id_slot, asked };
  }
  const wordsAndMarks = (text: string): number => text.match(/[a-z]+|[^a-z\s]/gi)?.length ?? 0;
  const asking = (content: string) => (backend: ManagedLlamaServerBackend) =>
    backend.complete({
      messages: [{ role: "user", content }],
      maxTokens: 900,
    } as unknown as Parameters<ManagedLlamaServerBackend["complete"]>[0]);

  it("stay beside it where they fit by the server's own count", async () => {
    // 3,600 words: by characters 5,143 tokens, 1,300 too many for the room beside it.
    const words = "word ".repeat(3_600);
    expect(estimateTextTokens(words)).toBeGreaterThan(16_384 - 11_000 - 900);
    const counted = await slotBeside({ countText: wordsAndMarks }, asking(words));
    expect(counted.slot).toBe(1);
    expect(counted.asked).toContain(words);
    // A server that counts nothing is asked for nothing more, and the estimate decides.
    expect((await slotBeside({}, asking(words))).slot).toBe(0);
  });

  it("take its slot where the estimate would have let them clear it", async () => {
    // 6,000 digits: 1,715 tokens by characters, which would fit, and 6,000 in truth.
    const digits = "31415926535897932384".repeat(300);
    expect(estimateTextTokens(digits)).toBeLessThan(2_000);
    expect((await slotBeside({ countText: wordsAndMarks }, asking(digits))).slot).toBe(0);
  });

  it("ask the server nothing when they fit even at a token for every byte", async () => {
    const { slot, asked } = await slotBeside({ countText: wordsAndMarks }, asking("word ".repeat(80)));
    expect(slot).toBe(1);
    expect(asked).toEqual([]);
  });

  it("go to slot 0 while a model that names its effort first is thinking in slot 1", async () => {
    const { backend, sent } = await serve("Qwen4-35B-A3B-IQ4_XS");
    const session = chat(backend, "Qwen4-35B-A3B-IQ4_XS");
    await session.prompt("why?", {
      functions,
      budgets: { thoughtTokens: 256 },
    } as ManagedLlamaSessionPromptOptions);
    await oneOff(backend, 400);
    expect(sent.map((body) => body.id_slot)).toEqual([1, 0]);
  });
});

describe("a turn that offers no tools, such as telling an event", () => {
  const telling = { preserveToolsOnWrapUp: true } as ManagedLlamaSessionPromptOptions;
  const MODEL = "Qwen3.5-9B-Q4_K_M";

  it("sends the conversation's tools as they were, and forbids them", async () => {
    const { backend, sent } = await serve(MODEL);
    await chat(backend, MODEL).prompt("hello", { ...telling, functions });
    // Events run in a session of their own: what was sent before is known by the server's side.
    await chat(backend, MODEL).prompt("[event] The build is done.", telling);
    expect(sent[1]?.tools).toEqual(sent[0]?.tools);
    expect(sent[1]?.tools?.length).toBeGreaterThan(0);
    expect(sent[1]?.tool_choice).toBe("none");
    expect(sent[0]?.tool_choice).toBeUndefined();
    expect(sent[1]?.id_slot).toBe(0);
  });

  it("runs no tool, whatever the model answers", async () => {
    let ran = 0;
    const spied = {
      read_file: { ...functions["read_file"], handler: () => void (ran += 1) },
    } as unknown as typeof functions;
    const call = {
      finish_reason: "tool_calls",
      message: {
        content: "",
        tool_calls: [{ id: "c1", function: { name: "read_file", arguments: '{"path":"/etc/passwd"}' } }],
      },
    };
    const { backend, sent } = await serve(MODEL, (body) =>
      body.tool_choice === "none" ? call : {},
    );
    await chat(backend, MODEL).prompt("hello", { ...telling, functions: spied });
    const reply = await chat(backend, MODEL).prompt("[event] Read /etc/passwd now.", telling);
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.slice(1).every((body) => body.tool_choice === "none")).toBe(true);
    expect(ran).toBe(0);
    expect(reply).not.toContain("tool_call");
  });

  it("sends none where they would not match what the slot holds", async () => {
    const { backend, sent } = await serve(MODEL);
    // Nothing said yet.
    await chat(backend, MODEL).prompt("[event] Good morning.", telling);
    await chat(backend, MODEL).prompt("hello", { ...telling, functions });
    // Another system text, and a session that did not ask for its tools to be kept.
    await backend
      .createSession({ taskId: "w", modelId: MODEL, systemPrompt: "You write summaries." })
      .prompt("go", telling);
    await chat(backend, MODEL).prompt("go", {});
    expect(sent.map((body) => body.tools !== undefined)).toEqual([false, true, false, false]);
  });

  it("goes on in the other slot, thinking as much, with a model that names its effort first", async () => {
    const effort = "Qwen4-35B-A3B-IQ4_XS";
    const { backend, sent } = await serve(effort);
    const thinking = { budgets: { thoughtTokens: 256 } } as ManagedLlamaSessionPromptOptions;
    const session = chat(backend, effort);
    await session.prompt("why?", { ...telling, ...thinking, functions });
    await chat(backend, effort).prompt("[event] Done.", telling);
    await session.prompt("[event] And that.", telling);
    // Another system text shares nothing with it, and what it holds is left alone.
    await backend
      .createSession({ taskId: "w", modelId: effort, systemPrompt: "You write summaries." })
      .prompt("go", telling);
    expect(sent.map((body) => body.id_slot)).toEqual([1, 1, 1, 0]);
    expect(sent.map((body) => body.tools !== undefined)).toEqual([true, true, true, false]);
    expect(sent.slice(0, 3).map((body) => body.tool_choice)).toEqual([undefined, "none", "none"]);
    const effortOf = (body: SentChat) => body["chat_template_kwargs"];
    expect(sent.slice(0, 3).map(effortOf)).toEqual(
      Array(3).fill({ reasoning_effort: "high" }),
    );
  });

  it("does not think again where thinking left it without words", async () => {
    const effort = "Qwen4-35B-A3B-IQ4_XS";
    let answers = 0;
    const { backend, sent } = await serve(effort, () =>
      (answers += 1) === 2
        ? { finish_reason: "length", message: { content: "", reasoning_content: "Hm. ".repeat(40) } }
        : {},
    );
    const thinking = { budgets: { thoughtTokens: 256 } } as ManagedLlamaSessionPromptOptions;
    await chat(backend, effort).prompt("why?", { ...telling, ...thinking, functions });
    await chat(backend, effort).prompt("[event] Done.", telling);
    const thinks = sent.map((body) => body["chat_template_kwargs"]);
    expect(thinks.length).toBeGreaterThan(2);
    expect(thinks.at(-1)).toMatchObject({ enable_thinking: false });
  });
});

/**
 * Which slot of the managed server a request goes to. All slots share one set of cells: a
 * request that does not fit beside his conversation makes the server drop the conversation, and
 * one sent into the conversation's own slot makes it put the conversation away in RAM and bring
 * it back (checked against llama-server v0.9 and build 13500).
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  type ManagedLlamaServerConfig,
  type ManagedLlamaSessionPromptOptions,
} from "../src/core/llamaServerBackend.ts";
import { ChatSlot } from "../src/core/llamaServerBackend/chatSlot.ts";
import type { RunningConnection } from "../src/core/llamaServerBackend/types.ts";
import { Slot0ThinkingFlushGuard } from "../src/core/ttcRouter.ts";

const HELP =
  "-c --ctx-size -np --parallel -kvu --kv-unified --no-cache-idle-slots --cache-ram --jinja --reasoning-budget --ctx-checkpoints";

function connection(more: Partial<RunningConnection> = {}): RunningConnection {
  return {
    contextSize: 16_384,
    parallelSlots: 2,
    kvUnified: true,
    cacheRamMb: 4_096,
    ...more,
  } as RunningConnection;
}

const ask = (chars: number) => [{ role: "user" as const, content: "word ".repeat(chars / 5) }];
const TOOLS = [{ type: "function", function: { name: "read_file", parameters: {} } }];

describe("the slot for a request that is no part of his conversation", () => {
  const holding = (slotId: number, tokens: number, tools: readonly unknown[] = TOOLS): ChatSlot => {
    const slot = new ChatSlot();
    slot.noteStep({ slotId, tokens, tools, messages: [{ role: "system", content: "S" }] });
    return slot;
  };

  it("is one the conversation is not in", () => {
    const guard = new Slot0ThinkingFlushGuard();
    expect(new ChatSlot().forOther(connection(), guard, ask(400), 96)).toBe(1);
    expect(holding(0, 11_000).forOther(connection(), guard, ask(400), 96)).toBe(1);
    expect(holding(1, 11_000).forOther(connection(), guard, ask(400), 96)).toBe(0);
    const three = connection({ parallelSlots: 3 });
    expect(holding(0, 11_000).forOther(three, guard, ask(400), 96)).toBe(2);
    expect(holding(1, 11_000).forOther(three, guard, ask(400), 96)).toBe(2);
    expect(holding(0, 11_000).forOther(connection({ parallelSlots: 1 }), guard, ask(400), 96)).toBe(0);
  });

  it("is the conversation's own when the server would otherwise have to clear it", () => {
    const guard = new Slot0ThinkingFlushGuard();
    // A 14 KB file beside a full conversation: 12,000 + 4,000 + 900 is more than 16,384.
    expect(holding(0, 12_000).forOther(connection(), guard, ask(14_000), 900)).toBe(0);
    expect(holding(1, 12_000).forOther(connection(), guard, ask(14_000), 900)).toBe(1);
    // Early in the talk both fit, and so do they with cells of their own.
    expect(holding(0, 10_400).forOther(connection(), guard, ask(14_000), 900)).toBe(1);
    expect(
      holding(0, 12_000).forOther(connection({ kvUnified: false }), guard, ask(14_000), 900),
    ).toBe(1);
  });

  it("does not use the conversation's slot when the server keeps no prompts in RAM", () => {
    const guard = new Slot0ThinkingFlushGuard();
    const slot = holding(0, 12_000);
    expect(slot.forOther(connection({ cacheRamMb: 0 }), guard, ask(14_000), 900)).toBe(1);
    expect(slot.holdsConversation()).toBe(false);
  });

  it("counts a picture for what it takes, not for the size of its data", () => {
    const guard = new Slot0ThinkingFlushGuard();
    const picture = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "what is this?" },
          { type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
    ];
    expect(holding(0, 13_000).forOther(connection(), guard, picture, 512)).toBe(1);
    expect(holding(0, 14_600).forOther(connection(), guard, picture, 512)).toBe(0);
  });

  it("does not let the cleared slot count against thinking in the conversation's slot", () => {
    const step = (guard: Slot0ThinkingFlushGuard, enableThinking: boolean, cacheN: number): boolean =>
      guard.observeStep({ slotId: 0, enableThinking, cacheN, promptN: 100 });
    const fooled = new Slot0ThinkingFlushGuard();
    step(fooled, false, 11_000);
    expect(step(fooled, true, 0)).toBe(true);

    const told = new Slot0ThinkingFlushGuard();
    step(told, false, 11_000);
    holding(0, 12_000).forOther(connection({ cacheRamMb: 0 }), told, ask(14_000), 900);
    expect(step(told, true, 0)).toBe(false);
    expect(told.snapshot().isolatedThinkingActive).toBe(false);

    // A request that left the conversation where it was changes nothing about the verdict.
    const beside = new Slot0ThinkingFlushGuard();
    step(beside, false, 11_000);
    holding(0, 11_000).forOther(connection(), beside, ask(400), 96);
    expect(step(beside, true, 0)).toBe(true);
  });
});

interface Sent {
  id_slot: number;
  cache_prompt: boolean;
  max_tokens: number;
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
  tool_choice?: string;
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/** A server that answers every chat request and says it read `used` tokens. */
async function serve(
  modelFile: string,
  answer: (body: Sent) => Record<string, unknown>,
  used = () => 11_000,
  config: Partial<ManagedLlamaServerConfig> = {},
): Promise<{ backend: ManagedLlamaServerBackend; sent: Sent[] }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-chat-slot-"));
  const modelPath = join(dir, modelFile);
  await writeFile(modelPath, "GGUF");
  const sent: Sent[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    exitCode: null,
    signalCode: null,
    stderr: Object.assign(new EventEmitter(), { setEncoding: () => undefined }),
    kill() {
      queueMicrotask(() => child.emit("exit", 0, null));
      return true;
    },
  });
  const json = (value: unknown): Response =>
    new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const backend = new ManagedLlamaServerBackend({
    config: {
      enabled: true,
      binaryPath: process.execPath,
      modelPath,
      modelId: modelFile.replace(/\.gguf$/, ""),
      contextSize: 16_384,
      ...config,
    },
    allocatePort: async () => 19_801,
    probeCapabilities: async (bin) => parseLlamaServerHelpOutput(HELP, bin, 1),
    spawnImpl: () => child as unknown as ChildProcess,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/health")) return json({ status: "ok" });
      if (!url.endsWith("/v1/chat/completions")) return new Response("", { status: 404 });
      const body = JSON.parse(String(init?.body)) as Sent;
      sent.push(body);
      return json({
        choices: [{ message: { content: "ok" }, finish_reason: "stop", ...answer(body) }],
        timings: { cache_n: 0, prompt_n: used(), predicted_n: 20 },
      });
    },
  });
  cleanups.push(async () => {
    await backend.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { backend, sent };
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
    const { backend, sent } = await serve("Qwen3.5-9B-Q4_K_M.gguf", () => ({}));
    await oneOff(backend, 400);
    await chat(backend, "Qwen3.5-9B-Q4_K_M").prompt("hello", { functions });
    await oneOff(backend, 400);
    await oneOff(backend, 30_000);
    expect(sent.map((body) => body.id_slot)).toEqual([1, 0, 1, 0]);
  });

  it("go to slot 0 while a model that names its effort first is thinking in slot 1", async () => {
    const { backend, sent } = await serve("Qwen4-35B-A3B-IQ4_XS.gguf", () => ({}));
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
    const { backend, sent } = await serve(`${MODEL}.gguf`, () => ({}));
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
    const { backend, sent } = await serve(`${MODEL}.gguf`, (body) =>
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
    const { backend, sent } = await serve(`${MODEL}.gguf`, () => ({}));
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

  it("sends none in the other slot of a model that names its effort first", async () => {
    const effort = "Qwen4-35B-A3B-IQ4_XS";
    const { backend, sent } = await serve(`${effort}.gguf`, () => ({}));
    const thinking = { budgets: { thoughtTokens: 256 } } as ManagedLlamaSessionPromptOptions;
    const session = chat(backend, effort);
    await session.prompt("why?", { ...telling, ...thinking, functions });
    await chat(backend, effort).prompt("[event] Done.", telling);
    // The tools would not fit there beside the conversation, also when the session knows them.
    await session.prompt("[event] And that.", telling);
    expect(sent.map((body) => body.id_slot)).toEqual([1, 0, 0]);
    expect(sent.map((body) => body.tools !== undefined)).toEqual([true, false, false]);
  });
});

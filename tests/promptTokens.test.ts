/**
 * Counting what is sent to the managed server, and cutting a conversation that has grown too
 * long for it. The estimate by characters is far off for a pasted log or a table of numbers, so
 * the server's own numbers decide, and a cut stays where it is until the window is full again.
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ContextCut,
  estimateWireTokens,
  fitWireMessagesToContext,
  parseReportedRequestTokens,
  withoutDroppedNotice,
  type WireContextMessage,
} from "../src/core/contextFit.ts";
import {
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  type ManagedLlamaSessionPromptOptions,
} from "../src/core/llamaServerBackend.ts";
import { PromptTokens } from "../src/core/llamaServerBackend/promptTokens.ts";
import type { WireMessage } from "../src/core/llamaServerBackend/types.ts";

/** Stands in for a tokenizer: a word is a token, and so is every digit and mark. */
const tokensIn = (text: string): number => text.match(/[a-z]+|[^a-z\s]/gi)?.length ?? 0;

const system: WireMessage = { role: "system", content: "You are Astra." };
const user = (content: string): WireMessage => ({ role: "user", content });
const reply = (content: string): WireMessage => ({ role: "assistant", content });

describe("counting a request", () => {
  function counter(): { tokens: PromptTokens; asked: string[] } {
    const asked: string[] = [];
    const tokens = new PromptTokens(async (text) => {
      asked.push(text);
      return tokensIn(text);
    });
    return { tokens, asked };
  }

  it("goes by the server's number for the last request, and asks only about what is new", async () => {
    const { tokens, asked } = counter();
    const first = [system, user("hello there my friend, how are you")];
    tokens.note(first, [], 10_000);
    const numbers = "31415926535 ".repeat(40);
    const next = [...first, reply("Fine."), user(numbers)];
    expect(await tokens.prepare(next, [], 10_100)).toBe(true);
    expect(tokens.count(next, [])).toBe(10_000 + 5 + 2 + 5 + 440);
    expect(asked).toContain(numbers);
    expect(asked).not.toContain(system.content);
    asked.length = 0;
    await tokens.prepare(next, [], 10_100);
    expect(asked).toEqual([]);
  });

  it("does not ask when the request fits even at a token for every byte", async () => {
    const { tokens, asked } = counter();
    const first = [system, user("hello")];
    tokens.note(first, [], 10_000);
    expect(await tokens.prepare([...first, reply("x".repeat(500)), user("ok")], [], 11_000)).toBe(
      true,
    );
    expect(asked).toEqual([]);
  });

  it("takes away what is no longer sent", async () => {
    const { tokens } = counter();
    const long = "one two three ".repeat(100);
    tokens.note([system, user(long), reply("ok"), user("and now?")], [], 1_000);
    await tokens.prepare([system, user("and now?")], [], 0);
    expect(tokens.count([system, user("and now?")], [])).toBe(1_000 - 305 - 6);
    expect(tokens.fixed([system, user("anything")], [])).toBe(1_000 - 305 - 6 - 8);
  });

  it("keeps the numbers of different instructions and tools apart", () => {
    const { tokens } = counter();
    const tools = [{ type: "function", function: { name: "read_file" } }];
    tokens.note([system, user("hi")], tools, 9_000);
    expect(tokens.count([system, user("hi")], tools)).toBe(9_000);
    expect(tokens.count([system, user("hi")], [])).toBeLessThan(100);
    expect(tokens.fixed([system], [])).toBeNull();
    expect(tokens.fixed([{ role: "system", content: "Another." }], tools)).toBeNull();
  });

  it("goes by characters while the server cannot say, and learns nothing from a picture", async () => {
    const silent = new PromptTokens(async () => null);
    const messages = [system, user("hello ".repeat(200))];
    expect(await silent.prepare(messages, [], 10)).toBe(false);
    expect(
      Math.abs(silent.count(messages, []) - estimateWireTokens(messages, [])),
    ).toBeLessThanOrEqual(2);
    const picture: WireMessage = { role: "user", content: [{ type: "text", text: "look" }] };
    expect(silent.note([system, picture], [], 5_000)).toBe(false);
    expect(silent.fixed([system], [])).toBeNull();
  });

  it("reads how large a refused request was", () => {
    const refusal = "returned HTTP 400: request (17795 tokens) exceeds the available context size (16384 tokens)";
    expect(parseReportedRequestTokens(new Error(refusal))).toBe(17_795);
    expect(parseReportedRequestTokens(new Error("request failed"))).toBeNull();
  });
});

describe("cutting a conversation that has grown too long", () => {
  const turn = (n: number): WireContextMessage[] => [
    { role: "user", content: `Question ${n}: ${"word ".repeat(40)}` },
    { role: "assistant", content: `Answer ${n}: ${"word ".repeat(60)}` },
  ];
  /** The requests of a conversation of `turns`, each fitted to 2,000 tokens. */
  function talk(turns: number, cut?: ContextCut): WireContextMessage[][] {
    const history: WireContextMessage[] = [{ role: "system", content: "You are Astra." }];
    const sent: WireContextMessage[][] = [];
    for (let n = 1; n <= turns; n += 1) {
      const [question, answer] = turn(n) as [WireContextMessage, WireContextMessage];
      history.push(question);
      const fit = fitWireMessagesToContext(history, [], 2_000, cut ? { cut } : {});
      expect(fit.estimatedTokens).toBeLessThanOrEqual(2_030);
      sent.push(fit.messages);
      history.push(answer);
    }
    return sent;
  }
  /** How many requests did not start with all of the one before. */
  const startedOver = (sent: WireContextMessage[][]): number =>
    sent.filter((messages, i) => {
      const before = sent[i - 1];
      return (
        before !== undefined &&
        JSON.stringify(messages.slice(0, before.length)) !== JSON.stringify(before)
      );
    }).length;

  it("cuts seldom and well, and not a little with every message", () => {
    expect(startedOver(talk(40))).toBeGreaterThan(20);
    const seldom = startedOver(talk(40, new ContextCut()));
    expect(seldom).toBeGreaterThan(0);
    expect(seldom).toBeLessThanOrEqual(8);
  });

  it("keeps the newest exchanges and says how many are gone", () => {
    const last = talk(40, new ContextCut()).at(-1) ?? [];
    expect(String(last.at(-1)?.content)).toContain("Question 40");
    expect(String(last.at(-2)?.content)).toContain("Answer 39");
    const shown = last.filter((message) => message.role === "user").length;
    expect(String(last[1]?.content)).toContain(`[Note: ${40 - shown} earlier turn(s)`);
    expect(withoutDroppedNotice(String(last[1]?.content))).toMatch(/^Question/);
    expect(withoutDroppedNotice("[Note: 3 earlier turns were fun]")).toBe(
      "[Note: 3 earlier turns were fun]",
    );
  });

  it("does not cut another conversation where the last one was cut", () => {
    const cut = new ContextCut();
    talk(40, cut);
    const other: WireContextMessage[] = [
      { role: "system", content: "You are Astra." },
      ...Array.from({ length: 6 }, (_, n) => [
        { role: "user" as const, content: `Other ${n}` },
        { role: "assistant" as const, content: "Yes." },
      ]).flat(),
      { role: "user", content: "And?" },
    ];
    const fit = fitWireMessagesToContext(other, [], 2_000, { cut });
    expect(fit.trimmed).toBe(false);
    expect(fit.messages).toEqual(other);
  });

  it("shortens old results in one go, and the last exchange's only as far as it must", () => {
    const read = (n: number): WireContextMessage[] => [
      { role: "user", content: `Read file ${n}` },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: `c${n}`, type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: `c${n}`, content: `${n} `.repeat(700) },
      { role: "assistant", content: "Read." },
    ];
    const messages: WireContextMessage[] = [
      { role: "system", content: "You are Astra." },
      ...[1, 2, 3, 4, 5].flatMap(read),
      { role: "user", content: "What was in it?" },
    ];
    const cut = new ContextCut();
    const { messages: sent, droppedTurns } = fitWireMessagesToContext(messages, [], 1_900, { cut });
    const lengths = sent.filter((m) => m.role === "tool").map((m) => String(m.content).length);
    expect(droppedTurns).toBe(0);
    expect(lengths.slice(0, 4).every((length) => length < 400)).toBe(true);
    expect(lengths[4]).toBe(1_400);
    // One more exchange later the same results are short, and no more than those.
    const later = fitWireMessagesToContext(
      [...messages, { role: "assistant", content: "Fives." }, { role: "user", content: "Sure?" }],
      [],
      1_900,
      { cut },
    ).messages;
    expect(later.slice(0, sent.length)).toEqual(sent);
  });
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Sent {
  messages: { role: string; content: string }[];
  tools?: unknown[];
}

const CONTEXT = 16_384;

/** A server that counts with `tokensIn` and refuses what does not fit, as the real one does. */
async function serve(): Promise<{
  backend: ManagedLlamaServerBackend;
  taken: { body: Sent; tokens: number }[];
  refused: number[];
}> {
  const dir = await mkdtemp(join(tmpdir(), "astra-tokens-"));
  const modelPath = join(dir, "Qwen3.5-9B-Q4_K_M.gguf");
  await writeFile(modelPath, "GGUF");
  const taken: { body: Sent; tokens: number }[] = [];
  const refused: number[] = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 4243,
    exitCode: null,
    signalCode: null,
    stderr: Object.assign(new EventEmitter(), { setEncoding: () => undefined }),
    kill() {
      queueMicrotask(() => child.emit("exit", 0, null));
      return true;
    },
  });
  const json = (value: unknown, status = 200): Response =>
    new Response(JSON.stringify(value), {
      status,
      headers: { "content-type": "application/json" },
    });
  const backend = new ManagedLlamaServerBackend({
    config: {
      enabled: true,
      binaryPath: process.execPath,
      modelPath,
      modelId: "Qwen3.5-9B-Q4_K_M",
      contextSize: CONTEXT,
    },
    allocatePort: async () => 19_802,
    probeCapabilities: async (bin) =>
      parseLlamaServerHelpOutput("-c --ctx-size -np --parallel --jinja --reasoning-budget", bin, 1),
    spawnImpl: () => child as unknown as ChildProcess,
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.endsWith("/health")) return json({ status: "ok" });
      const body = JSON.parse(String(init?.body)) as Sent & { content?: string };
      if (url.endsWith("/tokenize")) {
        return json({ tokens: Array.from({ length: tokensIn(body.content ?? "") }, () => 1) });
      }
      const tokens =
        // What the Qwen tokenizer makes of her tools: four fifths of the estimate.
        Math.ceil(JSON.stringify(body.tools ?? "").length / 4.6) +
        body.messages.reduce((sum, m) => sum + 5 + tokensIn(m.content ?? ""), 0);
      if (tokens >= CONTEXT) {
        refused.push(tokens);
        const message = `request (${tokens} tokens) exceeds the available context size (${CONTEXT} tokens), try increasing it`;
        return json({ error: { code: 400, message, type: "exceed_context_size_error" } }, 400);
      }
      taken.push({ body, tokens });
      return json({
        choices: [{ message: { content: "Fine." }, finish_reason: "stop" }],
        timings: { cache_n: 0, prompt_n: tokens, predicted_n: 3 },
      });
    },
  });
  cleanups.push(async () => {
    await backend.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  return { backend, taken, refused };
}

const functions = Object.fromEntries(
  Array.from({ length: 40 }, (_, i) => [
    `tool_${i}`,
    {
      description: "Looks something up in the notes of the ship and tells what it says. ".repeat(10),
      params: { type: "object", properties: { path: { type: "string" } } },
      handler: () => "text",
    },
  ]),
) as unknown as NonNullable<ManagedLlamaSessionPromptOptions["functions"]>;

const PASTES = {
  "a log": Array.from(
    { length: 400 },
    (_, i) => `2026-12-25T02:${10 + (i % 50)}:07.${100 + i}Z [warn] pid=${3000 + i} eth0: link down`,
  ).join("\n"),
  "hex": Array.from({ length: 3_000 }, (_, i) => ((i * 48_271) % 65_536).toString(16)).join(" "),
  "numbers": Array.from({ length: 3_000 }, (_, i) => (i * 7_919) % 100_003).join(","),
} as const;

describe("a pasted page the estimate is far off for", () => {
  it.each(Object.entries(PASTES))("keeps what fits of %s, and is not refused", async (_, page) => {
    const { backend, taken, refused } = await serve();
    const session = backend.createSession({
      taskId: "chat",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are Astra. ".repeat(900),
    });
    await session.prompt("hello", { functions });
    await session.prompt("how are you?", { functions });
    const text = `why is this?\n${page}`;
    await session.prompt(text, { functions });
    const asked = taken.at(-1);
    const kept = asked?.body.messages.at(-1)?.content ?? "";
    // The estimate by characters is what decided before.
    const before = fitWireMessagesToContext(
      asked?.body.messages.map((m, i, all) =>
        i === all.length - 1 ? user(text) : (m as WireMessage),
      ) ?? [],
      asked?.body.tools ?? [],
      Math.floor(CONTEXT * 0.95) - Math.floor(CONTEXT * 0.15),
    );
    const keptBefore = String(before.messages.at(-1)?.content);
    expect(kept.length).toBeGreaterThanOrEqual(keptBefore.length);
    expect(asked?.tokens).toBeGreaterThan(CONTEXT * 0.8);
    await session.prompt("and now?", { functions });
    expect(refused).toEqual([]);
  });

  it("loses no more than it must when it is the very first message", async () => {
    const { backend, taken, refused } = await serve();
    const session = backend.createSession({
      taskId: "chat",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are Astra. ".repeat(900),
    });
    await session.prompt(PASTES.numbers, { functions });
    expect(refused).toEqual([]);
    expect(taken[0]?.tokens).toBeGreaterThan(CONTEXT * 0.6);
  });
});

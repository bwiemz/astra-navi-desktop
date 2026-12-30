/**
 * Counting what is sent to the managed server, and cutting a conversation that has grown too
 * long for it. The estimate by characters is far off for a pasted log or a table of numbers, so
 * the server's own numbers decide, and a cut stays where it is until the window is full again.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ContextCut,
  estimateWireTokens,
  fitWireMessagesToContext,
  parseReportedRequestTokens,
  withoutDroppedNotice,
  type WireContextMessage,
} from "../src/core/contextFit.ts";
import { SessionKvPrefixStabilizer } from "../src/core/kvPrefix.ts";
import type { ManagedLlamaSessionPromptOptions } from "../src/core/llamaServerBackend.ts";
import { fitRequest } from "../src/core/llamaServerBackend/fitRequest.ts";
import { PromptTokens, promptTokensOf } from "../src/core/llamaServerBackend/promptTokens.ts";
import type { RunningConnection, WireMessage } from "../src/core/llamaServerBackend/types.ts";
import { serveManaged, type SentChat, type ServerStandIn } from "./helpers/managedServerStandIn.ts";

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

  it("knows by its last count what instructions and tools come to when a tool is added", () => {
    const { tokens } = counter();
    const tool = (n: number) => ({
      type: "function",
      function: { name: `tool_${n}`, description: "Looks something up in the notes. ".repeat(20) },
    });
    const tools = Array.from({ length: 20 }, (_, n) => tool(n));
    const estimated = estimateWireTokens([system], tools);
    tokens.note([system, user("hi")], tools, Math.round(estimated * 0.8) + 6);
    // Said beside a long talk, whose own estimate is off, the next number changes nothing.
    tokens.note([system, user("0123456789".repeat(400))], tools, Math.round(estimated * 0.8) + 4_005);
    const more = [...tools, tool(20)];
    expect(tokens.fixed([system], more)).toBeNull();
    const added = estimateWireTokens([system], more) - estimated;
    expect(tokens.count([system], more)).toBeCloseTo((estimated + added) * 0.8, -1);
    // A request without tools is another kind of text.
    expect(tokens.count([system], [])).toBe(Math.ceil(estimateWireTokens([system], [])));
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

  it("counts the words beside a picture as it counts others", async () => {
    const { tokens, asked } = counter();
    const words = "what is this and that ".repeat(40);
    const picture: WireMessage = {
      role: "user",
      content: [
        { type: "text", text: words },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
      ],
    };
    const alone = tokens.count([system, { role: "user", content: [picture.content?.[1] as never] }], []);
    await tokens.prepare([system, picture], [], 10);
    expect(asked).toContain(words);
    expect(tokens.count([system, picture], [])).toBe(alone + 200);
  });

  it("says the most a request can come to that goes on from nothing read before", async () => {
    const { tokens, asked } = counter();
    const words = "one two three ".repeat(200);
    const around = 32 + 2 * 5;
    // At a token for every byte it fits, so nobody is asked.
    expect(await tokens.alone([system, user(words)], [], 3_000)).toBe(14 + 2_800 + around);
    expect(asked).toEqual([]);
    const counted = await tokens.alone([system, user(words)], [], 2_000);
    expect(asked).toEqual([words]);
    expect(counted).toBeGreaterThanOrEqual(600 + around);
    expect(counted).toBeLessThan(600 + around + 14);
    // Tools go by the estimate, which is above what they come to.
    const tools = [{ type: "function", function: { name: "read_file" } }];
    expect(await tokens.alone([system, user(words)], tools, 2_000)).toBeGreaterThan(counted + 300);
    const silent = new PromptTokens(async () => null);
    expect(await silent.alone([system, user(words)], [], 2_000)).toBeCloseTo(4 + 800 + around, -1);
  });

  it("asks a server that does not answer no more for five minutes, and then again", async () => {
    let asked = 0;
    let answers = false;
    const hanging = (async (_url: unknown, init?: RequestInit) => {
      asked += 1;
      if (answers) return new Response(JSON.stringify({ tokens: [1, 2, 3] }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }) as typeof fetch;
    const limit = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
      const waited = new AbortController();
      setTimeout(() => waited.abort(new DOMException("too long", "TimeoutError")), 1);
      return waited.signal;
    });
    let at = 1_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => at);
    try {
      const conn = { baseUrl: "http://127.0.0.1:19801", apiKey: "x" } as RunningConnection;
      const tokens = promptTokensOf(conn, hanging);
      const message = (n: number) => [system, user(`${n}: ${"and so on ".repeat(30)}`)];
      expect(await tokens.prepare(message(1), [], 10)).toBe(false);
      expect(asked).toBe(1);
      at += 4 * 60_000;
      for (const n of [2, 3, 4]) expect(await tokens.prepare(message(n), [], 10)).toBe(false);
      expect(asked).toBe(1);
      at += 61_000;
      answers = true;
      expect(await tokens.prepare(message(5), [], 10)).toBe(true);
      expect(asked).toBe(2);
      expect(await tokens.prepare(message(6), [], 10)).toBe(true);
      expect(asked).toBe(3);
    } finally {
      limit.mockRestore();
      clock.mockRestore();
    }
  });

  it("asks again at once after a question that his next message stopped", async () => {
    let asked = 0;
    const conn = { baseUrl: "http://127.0.0.1:19801", apiKey: "x" } as RunningConnection;
    const tokens = promptTokensOf(conn, (async (_url: unknown, init?: RequestInit) => {
      asked += 1;
      if (asked > 1) return new Response(JSON.stringify({ tokens: [1, 2, 3] }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    }) as typeof fetch);
    const messages = [system, user("and so on ".repeat(30))];
    const stop = new AbortController();
    const waiting = tokens.prepare(messages, [], 10, stop.signal);
    stop.abort();
    expect(await waiting).toBe(false);
    expect(await tokens.prepare(messages, [], 10)).toBe(true);
    expect(asked).toBe(2);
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

  describe("with a page pasted that takes much of the window", () => {
    /** A token is a character here; her instructions take 10,200 of 20,000. */
    const count = (messages: readonly WireContextMessage[]): number =>
      messages.reduce(
        (tokens, { role, content }) =>
          tokens + (role === "system" ? 10_200 : 5 + withoutDroppedNotice(String(content)).length),
        0,
      );
    /** Says these many characters, one message each, and answers with 200. */
    function pasted(sizes: readonly number[], cut?: ContextCut): WireContextMessage[][] {
      const history: WireContextMessage[] = [{ role: "system", content: "You are Astra." }];
      return sizes.map((size, n) => {
        history.push({ role: "user", content: `${n}:`.padEnd(size, "w") });
        const fit = fitWireMessagesToContext(history, [], 20_000, { count, ...(cut ? { cut } : {}) });
        expect(fit.estimatedTokens).toBeLessThanOrEqual(20_000);
        history.push({ role: "assistant", content: `${n}:`.padEnd(200, "a") });
        return fit.messages;
      });
    }
    const said = (messages: WireContextMessage[] | undefined): number[] =>
      (messages ?? [])
        .filter((message) => message.role === "user")
        .map((message) => Number.parseInt(withoutDroppedNotice(String(message.content)), 10));
    const small = Array<number>(14).fill(100);

    it("sends as much of the talk before it as fits", () => {
      for (const pages of [[6_500], [4_000, 4_000], [5_000, 5_000]]) {
        const sizes = [...small, ...pages];
        expect(said(pasted(sizes, new ContextCut()).at(-1)), String(pages)).toEqual(
          said(pasted(sizes).at(-1)),
        );
      }
    });

    it("keeps the first page while there is room for both, and cuts for it once", () => {
      const sent = pasted([...small, 4_000, 4_000, 100, 100, 100, 100], new ContextCut());
      for (const messages of sent.slice(15)) expect(said(messages)).toContain(14);
      expect(startedOver(sent.slice(16))).toBe(0);
    });

    it("still cuts well for a small message, and as seldom", () => {
      const many = Array.from({ length: 200 }, (_, n) => 20 + ((n * 7_919) % 160));
      const seldom = startedOver(pasted(many, new ContextCut()));
      expect(seldom).toBeGreaterThan(3);
      expect(seldom).toBeLessThanOrEqual(16);
      expect(startedOver(pasted(many))).toBeGreaterThan(100);
    });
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

  it("leaves what it is told to free, and the cut then holds for the message that fills it", () => {
    const history = [
      { role: "system" as const, content: "You are Astra." },
      ...Array.from({ length: 12 }, (_, n) => turn(n)).flat(),
    ];
    const size = estimateWireTokens(history);
    const cut = new ContextCut();
    const fits = fitWireMessagesToContext(history, [], size + 50, { cut });
    expect(fits.trimmed).toBe(false);
    const ahead = fitWireMessagesToContext(
      [...history, { role: "user", content: "." }],
      [],
      size + 50,
      { cut, spare: 200 },
    );
    expect(ahead.droppedTurns).toBeGreaterThan(0);
    expect(ahead.estimatedTokens).toBeLessThanOrEqual(size + 50 - 200);
    const his: WireContextMessage = { role: "user", content: "word ".repeat(120) };
    const sent = fitWireMessagesToContext([...history, his], [], size + 50, { cut });
    expect(sent.messages.slice(0, -1)).toEqual(ahead.messages.slice(0, -1));
  });

  it("folds finished tool work again that was folded once, and nothing more for one message", () => {
    const step = (id: string, letter: string): WireContextMessage[] => [
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id, type: "function", function: { name: "read_file", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: id, content: `${letter} `.repeat(900) },
    ];
    const work = (n: number): WireContextMessage[] => [
      { role: "user", content: `Compare the files of ${n}` },
      ...["a", "b", "c"].flatMap((letter) => step(`${letter}${n}`, letter)),
      { role: "assistant", content: `They differ in ${n} lines.` },
    ];
    const history: WireContextMessage[] = [
      { role: "system", content: "You are Astra." },
      ...[1, 2, 3].flatMap(work),
    ];
    const options = { enableContextFolding: true, cut: new ContextCut() };
    const ask = (question: string, most: number) =>
      fitWireMessagesToContext([...history, { role: "user", content: question }], [], most, options);
    const all = estimateWireTokens(history);
    const folded = ask("Which is longest?", Math.floor(all * 0.8));
    expect(folded.folded).toBe(true);
    // With room for all of it, what the server has read of it still stays as it was sent.
    const later = ask("And which is shortest?", all * 4);
    expect(later.messages.slice(0, -1)).toEqual(folded.messages.slice(0, -1));
    history[1] = { role: "user", content: "Compare other files" };
    expect(ask("And which is shortest?", all * 4).folded).toBeUndefined();
  });

  it("lets the turn he is in take more before it is cut, once nothing earlier is left", () => {
    const page = "word ".repeat(1_300);
    const messages: WireContextMessage[] = [
      { role: "system", content: "You are Astra." },
      ...turn(1),
      { role: "user", content: page },
    ];
    const strict = fitWireMessagesToContext(messages, [], 1_800);
    expect(String(strict.messages.at(-1)?.content)).toContain("cut to fit the context window");
    const kind = fitWireMessagesToContext(messages, [], 1_800, { mostForTurn: 2_000 });
    expect(kind.messages.at(-1)?.content).toContain(page);
    expect(kind.droppedTurns).toBe(1);
    expect(kind.budget).toBe(2_000);
    // Never for what was said earlier.
    const short = [...messages.slice(0, 3), ...turn(2), ...turn(3), { role: "user", content: "ok" }];
    const full = estimateWireTokens(short as WireContextMessage[]);
    const cut = fitWireMessagesToContext(short as WireContextMessage[], [], 1_024, { mostForTurn: 9_000 });
    expect(full).toBeLessThan(1_024);
    expect(cut.trimmed).toBe(false);
  });
});

/**
 * On a real computer `save_task` came on offer in the middle of a talk about a file. The server had
 * not counted that tool list, so the request was held to the lower limit of an estimate, room for his
 * next words was kept free besides, and the last three exchanges went. At "How much do points 1, 2
 * and 3 cost together?" neither the file nor her answer with the three costs was there.
 */
describe("a tool that comes on offer in the middle of a talk", () => {
  const CONTEXT = 16_384;
  const FIXED = 12_300;
  const tool = (name: string, words = 38) => ({ type: "function", function: { name, description: "Looks something up in the notes. ".repeat(words) } });
  const tools = Array.from({ length: 47 }, (_, n) => tool(`tool_${n}`));
  const more = [...tools, tool("save_task", 45)];
  const sizeOf = (messages: readonly WireMessage[]): number =>
    messages.slice(1).reduce((sum, { content, tool_calls }) => sum + 5 + tokensIn(String(content ?? "")) + (tool_calls ? 24 + tokensIn(JSON.stringify(tool_calls)) : 0), 0);
  const COSTS = "Point 1 costs 540 euros, point 2 costs 720 euros and point 3 costs 110 euros.";
  const reading = (at: number, question: string, answer: string, words = 400): WireMessage[] => [
    user(question),
    { role: "assistant", content: null, tool_calls: [{ id: `c${at}`, type: "function", function: { name: "read_file", arguments: '{"path":"/home/alex/yearly.txt"}' } }] },
    { role: "tool", tool_call_id: `c${at}`, content: "a point about the garden and what it costs ".repeat(words / 8) },
    reply(answer),
  ];
  const talk: WireMessage[] = [
    system,
    user("How do I sharpen a knife?"),
    reply("With a stone, slowly and at the same angle. ".repeat(20)),
    ...reading(1, "What is in /home/alex/yearly.txt?", "Thirty points of the house meeting. ".repeat(16)),
    ...reading(2, "What does point 7 cost?", "Point 7, the garden beds, costs 840 euros. ".repeat(6)),
    ...reading(3, "And points 1 to 5, with their costs and days?", COSTS),
  ];
  const LATER = user("How much do points 1, 2 and 3 cost together?");

  async function asked({ counted, ahead, words = 0 }: { counted: boolean; ahead: boolean; words?: number }) {
    const tokens = new PromptTokens(async (text) => tokensIn(text));
    const said = words === 0 ? talk : [...talk.slice(0, -1), reply(`${COSTS} ${"It was a long evening. ".repeat(words / 5)}`)];
    const noted = said.slice(0, 7);
    tokens.note(noted, tools, FIXED + sizeOf(noted));
    if (counted) tokens.note(noted, more, FIXED + 380 + sizeOf(noted));
    const limits = { contextTokens: CONTEXT };
    if (ahead) await fitRequest(tokens, said, more, { ...limits, spare: 360 });
    const fitted = await fitRequest(tokens, [...said, LATER], more, limits);
    return { ...fitted, text: fitted.messages.map(({ content }) => String(content)).join("\n"), size: FIXED + 380 + sizeOf(fitted.messages) };
  }

  it.each([
    { counted: false, ahead: true },
    { counted: false, ahead: false },
    { counted: true, ahead: true },
    { counted: true, ahead: false },
  ])("keeps what he goes on from: counted $counted, read ahead $ahead", async (how) => {
    const { text, size, messages, droppedTurns } = await asked(how);
    // A tool more is no reason to let go of more than had to go once the server counted it.
    expect(droppedTurns).toBeLessThanOrEqual((await asked({ ...how, counted: true })).droppedTurns);
    expect(text).toContain(COSTS);
    expect(JSON.stringify(messages)).toContain("yearly.txt");
    expect(text).toContain(String(LATER.content));
    // The least that is kept for her reply.
    expect(size).toBeLessThan(CONTEXT * 0.9);
  });

  it("keeps the beginning of an answer that is too long for the room", async () => {
    for (const words of [1_500, 2_000, 6_000]) {
      const { text, size, messages } = await asked({ counted: false, ahead: true, words });
      expect(text, String(words)).toContain(`${COSTS} It was a long evening.`);
      expect(text, String(words)).toMatch(/more characters cut to fit the context window\]/);
      expect(text, String(words)).toContain("for anything not said below, read it again");
      expect(JSON.stringify(messages), String(words)).toContain("yearly.txt");
      expect(text, String(words)).toContain(String(LATER.content));
      expect(size, String(words)).toBeLessThan(CONTEXT * 0.9);
      // All the room there is, and not only a line of it.
      expect(size, String(words)).toBeGreaterThan(CONTEXT * 0.85);
    }
  });

  it("lets go of the text she read, and not of her answer, where that is as much as fits", async () => {
    for (const words of [800, 900, 1_000, 1_100]) {
      const { text, size, messages } = await asked({ counted: false, ahead: true, words });
      expect(text, String(words)).toContain(COSTS);
      expect(JSON.stringify(messages), String(words)).toContain("yearly.txt");
      expect(size, String(words)).toBeLessThan(CONTEXT * 0.9);
    }
  });
});

describe("the order of the tools", () => {
  const tool = (name: string) => ({ type: "function" as const, function: { name, parameters: {} } });
  const stabilizer = () => new SessionKvPrefixStabilizer<ReturnType<typeof tool>>();
  const names = (tools: readonly ReturnType<typeof tool>[]) => tools.map((t) => t.function.name);
  const request = (offered: string[], text = "hi") => ({
    messages: [system, user(text)],
    tools: offered.map(tool),
    allowTools: true,
    monotonicAppendOnly: true,
  });

  it("stays when the messages are rewritten, for those still offered", () => {
    const one = stabilizer();
    one.stabilize(request(["b", "c", "d"]));
    one.stabilize(request(["a", "b", "c", "d"]));
    one.forgetMessages();
    expect(names(one.stabilize(request(["a", "b", "c", "e"])).tools)).toEqual(["b", "c", "a", "e"]);
    one.reset();
    expect(names(one.stabilize(request(["a", "b", "c", "e"])).tools)).toEqual(["a", "b", "c", "e"]);
  });

  it("is not changed by a look at what would be sent", () => {
    const one = stabilizer();
    const clock = (time: string): WireMessage => ({
      role: "system",
      content: `You are Astra.\nCurrent time: ${time}`,
    });
    const said = [user("hi"), reply("Hello.")];
    const first = one.stabilize({ ...request(["b"]), messages: [clock("10:00"), user("hi")] });
    const before = one.getMetrics();
    const look = one.preview({
      ...request(["a", "b"]),
      messages: [clock("10:05"), ...said, user(".")],
    });
    // His first message still carries the time it was sent with, as it will when he writes.
    expect(look.messages.slice(0, 2)).toEqual(first.messages);
    expect(one.getMetrics()).toEqual(before);
    const next = one.stabilize({
      ...request(["b"]),
      messages: [clock("10:07"), ...said, user("and?")],
    });
    expect(next.messages.slice(0, -1)).toEqual(look.messages.slice(0, -1));
    expect(names(next.tools)).toEqual(["b"]);
  });
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const CONTEXT = 16_384;

/** A server that counts with `tokensIn`. */
async function serve(): Promise<ServerStandIn> {
  const server = await serveManaged({
    contextSize: CONTEXT,
    count: sizeOf,
    countText: tokensIn,
  });
  cleanups.push(server.close);
  return server;
}

/** What the Qwen tokenizer makes of her tools is four fifths of the estimate. */
const sizeOf = (body: SentChat): number =>
  Math.ceil(JSON.stringify(body.tools ?? "").length / 4.6) +
  body.messages.reduce((sum, m) => sum + 5 + tokensIn(m.content ?? ""), 0);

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
    const { backend, sent, refused } = await serve();
    const session = backend.createSession({
      taskId: "chat",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are Astra. ".repeat(900),
    });
    await session.prompt("hello", { functions });
    await session.prompt("how are you?", { functions });
    const text = `why is this?\n${page}`;
    await session.prompt(text, { functions });
    const asked = sent.at(-1);
    const kept = asked?.messages.at(-1)?.content ?? "";
    // The estimate by characters is what decided before.
    const before = fitWireMessagesToContext(
      asked?.messages.map((m, i, all) =>
        i === all.length - 1 ? user(text) : (m as WireMessage),
      ) ?? [],
      asked?.tools ?? [],
      Math.floor(CONTEXT * 0.95) - Math.floor(CONTEXT * 0.15),
    );
    const keptBefore = String(before.messages.at(-1)?.content);
    expect(kept.length).toBeGreaterThanOrEqual(keptBefore.length);
    expect(asked && sizeOf(asked)).toBeGreaterThan(CONTEXT * 0.8);
    await session.prompt("and now?", { functions });
    expect(refused).toEqual([]);
  });

  it("loses no more than it must when it is the very first message", async () => {
    const { backend, sent, refused } = await serve();
    const session = backend.createSession({
      taskId: "chat",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are Astra. ".repeat(900),
    });
    await session.prompt(PASTES.numbers, { functions });
    expect(refused).toEqual([]);
    expect(sent[0] && sizeOf(sent[0])).toBeGreaterThan(CONTEXT * 0.6);
  });
});

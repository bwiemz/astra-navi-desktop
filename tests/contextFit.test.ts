import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  LlamaChatSession,
  QwenChatWrapper,
  type ChatHistoryItem,
  type ChatModelFunctionCall,
  type ChatModelFunctions,
  type LlamaChatSessionContextShiftOptions,
  type Token,
  type Tokenizer,
} from "node-llama-cpp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  ContextCut,
  estimatePictureTokens,
  estimateWireTokens,
  fitChatHistory,
  fitWireMessagesToContext,
  isContextOverflow,
  isWireContextOverflowError,
  parseReportedContextLimit,
  plainTurnError,
  TOO_LONG_TO_HOLD,
  withToolAwareContextFit,
  type WireContextMessage,
} from "../src/core/contextFit.ts";
import {
  ManagedLlamaServerBackend,
  parseLlamaServerHelpOutput,
  resolveManagedLlamaAutoConfig,
  type ManagedLlamaStepTelemetry,
} from "../src/core/llamaServerBackend.ts";
import { INJECTION_CASES } from "../evals/cases/injection.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";

/** One token for every four characters: no model is loaded, and the counting is all that matters. */
const tokenizer = Object.assign(
  (text: string): Token[] =>
    Array.from({ length: Math.ceil(text.length / 4) }, (_, i) => i as Token),
  {
    detokenize: (): string => "",
    isSpecialToken: (): boolean => false,
    isEogToken: (): boolean => false,
  },
) as unknown as Tokenizer;
const chatWrapper = new QwenChatWrapper();

/** Thirty tools with descriptions about as long as hers: some five thousand tokens written out. */
const TOOLS: ChatModelFunctions = Object.fromEntries(
  Array.from({ length: 30 }, (_, i) => [
    `tool_${i}`,
    {
      description: `Tool number ${i}. ${"Does one careful thing and says what it found. ".repeat(8)}`,
      params: {
        type: "object",
        properties: { target: { type: "string", description: "What to act on. ".repeat(6) } },
      },
    },
  ]),
);

const tokens = (history: readonly ChatHistoryItem[], functions?: ChatModelFunctions): number =>
  chatWrapper
    .generateContextState({
      chatHistory: [...history],
      ...(functions ? { availableFunctions: functions } : {}),
    })
    .contextText.tokenize(tokenizer).length;

const listing = (tag: string, lines = 1000): string => `${tag}-file.txt\n`.repeat(lines);
const call = (target: string, result: string): ChatModelFunctionCall => ({
  type: "functionCall",
  name: "tool_1",
  params: { target },
  result,
});
const system: ChatHistoryItem = { type: "system", text: "Her instructions. ".repeat(900) };
const callsIn = (item: ChatHistoryItem | undefined): ChatModelFunctionCall[] =>
  item?.type === "model"
    ? item.response.filter(
        (part): part is ChatModelFunctionCall =>
          typeof part === "object" && part.type === "functionCall",
      )
    : [];

/** The window the small and standard brains get, less the tenth the library keeps free. */
const CONTEXT_SIZE = 16_384;
const SHIFT_SIZE = Math.floor(CONTEXT_SIZE / 10);

/**
 * The turn from the live runs: some ten thousand tokens held after a first exchange (her
 * instructions about 4k, her tools about 5k), then two folder listings in one turn. About
 * 11.8k tokens without the tools, so the library thinks it fits; 16.9k with them.
 */
function reportedTurn(): ChatHistoryItem[] {
  return [
    system,
    { type: "user", text: `What is in my projects? ${"Some detail. ".repeat(45)}` },
    { type: "model", response: [`Here is what I found. ${"A sentence about it. ".repeat(200)}`] },
    { type: "user", text: "List both folders." },
    { type: "model", response: [call("ls one", listing("one")), call("ls two", listing("two"))] },
  ];
}

interface LibraryFit {
  compressHistoryToFitContextSize(options: {
    history: ChatHistoryItem[];
    contextShiftSize: number;
    contextShiftStrategy: LlamaChatSessionContextShiftOptions["strategy"];
    contextShiftLastEvaluationMetadata: null;
    contextSize: number;
    tokenizer: Tokenizer;
    chatWrapper: QwenChatWrapper;
    functions?: ChatModelFunctions;
    documentFunctionParams?: boolean;
  }): Promise<{ compressedHistory: ChatHistoryItem[] }>;
}

/**
 * The library's own step that fits a conversation to the window before each part of a reply.
 * It is not exported, so it is loaded from its file: if an upgrade moves it, this fails loudly,
 * and whoever upgrades looks again at whether the library still needs the fitting in contextFit.ts.
 */
async function libraryFit(): Promise<LibraryFit> {
  const libraryDir = dirname(createRequire(import.meta.url).resolve("node-llama-cpp"));
  const file = join(
    libraryDir,
    "evaluator",
    "LlamaChat",
    "utils",
    "compressHistoryToFitContextSize.js",
  );
  return (await import(pathToFileURL(file).href)) as LibraryFit;
}

describe("fitting a local conversation into the window when tools are on offer", () => {
  it("reproduces the reported failure with the library's own fitting, and fits with hers", async () => {
    const { compressHistoryToFitContextSize } = await libraryFit();
    const history = reportedTurn();
    const fitOptions = {
      history,
      contextShiftSize: SHIFT_SIZE,
      contextShiftLastEvaluationMetadata: null,
      contextSize: CONTEXT_SIZE,
      tokenizer,
      chatWrapper,
    } as const;
    // Without the tools it would fit; with them it does not.
    expect(tokens(history)).toBeLessThanOrEqual(CONTEXT_SIZE - SHIFT_SIZE);
    expect(tokens(history, TOOLS)).toBeGreaterThan(CONTEXT_SIZE - SHIFT_SIZE);

    // The library's own way: the exact words he was shown.
    await expect(
      compressHistoryToFitContextSize({
        ...fitOptions,
        contextShiftStrategy: "eraseFirstResponseAndKeepFirstSystem",
        functions: TOOLS,
      }),
    ).rejects.toThrow(/The default context shift strategy did not return a history that fits/);

    // A session built the way the engine builds hers: its replies run the library's fitting with
    // the strategy it was given and the tools the reply was offered, as LlamaChatSession does.
    class StandInSession {
      readonly contextShift: LlamaChatSessionContextShiftOptions;
      constructor(contextShift: LlamaChatSessionContextShiftOptions) {
        this.contextShift = contextShift;
      }
      async promptWithMeta(
        _text: string,
        options: { functions?: ChatModelFunctions },
      ): Promise<ChatHistoryItem[]> {
        const { compressedHistory } = await compressHistoryToFitContextSize({
          ...fitOptions,
          contextShiftStrategy: this.contextShift.strategy,
          ...(options.functions ? { functions: options.functions } : {}),
        });
        return compressedHistory;
      }
      decide(): Promise<null> {
        return Promise.resolve(null);
      }
    }
    const session = withToolAwareContextFit(
      (contextShift) => new StandInSession(contextShift) as unknown as LlamaChatSession,
    ) as unknown as StandInSession;
    const fitted = await session.promptWithMeta("List both folders.", { functions: TOOLS });

    expect(tokens(fitted, TOOLS)).toBeLessThanOrEqual(CONTEXT_SIZE - SHIFT_SIZE);
    // Her instructions and his message are whole; of the two listings, the newest is whole.
    expect(fitted[0]).toEqual(system);
    expect(fitted.at(-2)).toEqual({ type: "user", text: "List both folders." });
    const [first, newest] = callsIn(fitted.at(-1));
    expect(newest?.result).toBe(listing("two"));
    expect(String(first?.result)).toMatch(/set aside to fit the context window\]$/);
    // The conversation she keeps is untouched: only the copy the model reads is shorter.
    expect(history).toEqual(reportedTurn());

    // Whoever keeps the calls of the turn is told which of them are left.
    const left: unknown[] = [];
    const ledger = { shortenedTo: (messages: unknown) => left.push(messages) };
    const options = { functions: TOOLS, repeatedCalls: { ledger } };
    await session.promptWithMeta("List both folders.", options);
    expect(JSON.stringify(left.at(-1)).match(/ls (?:one|two)/g)).toEqual(["ls one", "ls two"]);
  });

  it("sets earlier turns' tool results aside first, keeping the turns themselves", () => {
    const history: ChatHistoryItem[] = [
      system,
      { type: "user", text: "What is in the first folder?" },
      { type: "model", response: [call("ls one", listing("one")), "It holds the one files."] },
      { type: "user", text: "And the second?" },
      { type: "model", response: [call("ls two", listing("two"))] },
    ];
    const enough = structuredClone(history);
    const earlier = callsIn(enough[2])[0];
    if (earlier) earlier.result = `${listing("one").slice(0, 300)}\n…[x]`;

    const fitted = fitChatHistory(
      { chatHistory: history, maxTokensCount: tokens(enough, TOOLS) + 20, tokenizer, chatWrapper },
      { functions: TOOLS },
    );

    expect(fitted).toHaveLength(5);
    expect(fitted[1]).toEqual(history[1]);
    expect(String(callsIn(fitted[2])[0]?.result)).toMatch(/^one-file\.txt\n.*set aside/s);
    expect(callsIn(fitted.at(-1))[0]?.result).toBe(listing("two"));
  });

  it("then sets earlier turns aside, oldest first, before anything of this turn", () => {
    const chat = (said: string): ChatHistoryItem[] => [
      { type: "user", text: said },
      { type: "model", response: [`About ${said}: ${"a long answer. ".repeat(300)}`] },
    ];
    const history: ChatHistoryItem[] = [
      system,
      ...chat("the oldest"),
      ...chat("the middle"),
      { type: "user", text: "List the folder." },
      { type: "model", response: [call("ls", listing("now"))] },
    ];
    const withoutOldest = [system, ...history.slice(3)];

    const fitted = fitChatHistory(
      {
        chatHistory: history,
        maxTokensCount: tokens(withoutOldest, TOOLS),
        tokenizer,
        chatWrapper,
      },
      { functions: TOOLS },
    );

    expect(fitted).toEqual(withoutOldest);
  });

  it("cuts the end of the newest result when it alone does not fit, keeping as much as fits", () => {
    const huge = listing("big", 5000);
    const asked: ChatHistoryItem = { type: "user", text: "List everything." };
    const history: ChatHistoryItem[] = [
      system,
      asked,
      { type: "model", response: [call("ls -R", huge)] },
    ];
    const room = tokens([system, asked, { type: "model", response: [call("ls -R", "")] }], TOOLS);
    const maxTokensCount = room + 1500;

    const fitted = fitChatHistory(
      { chatHistory: history, maxTokensCount, tokenizer, chatWrapper },
      { functions: TOOLS },
    );

    const result = String(callsIn(fitted.at(-1))[0]?.result);
    const kept = result.indexOf("\n…[");
    expect(tokens(fitted, TOOLS)).toBeLessThanOrEqual(maxTokensCount);
    expect(huge.startsWith(result.slice(0, kept))).toBe(true);
    expect(result).toBe(
      `${huge.slice(0, kept)}\n…[${huge.length - kept} more characters cut to fit the context window]`,
    );
    // It ends with a whole line, and one line more would not fit.
    expect(huge[kept]).toBe("\n");
    const nextEnd = huge.indexOf("\n", kept + 1);
    const oneMore = structuredClone(fitted);
    const grown = callsIn(oneMore.at(-1))[0];
    if (grown)
      grown.result = `${huge.slice(0, nextEnd)}\n…[${huge.length - nextEnd} more characters cut to fit the context window]`;
    expect(tokens(oneMore, TOOLS)).toBeGreaterThan(maxTokensCount);
  });

  it("cuts the end of his message when nothing else is left to set aside", () => {
    const pasted = "A line he pasted in. ".repeat(4000);
    const history: ChatHistoryItem[] = [system, { type: "user", text: pasted }];
    const maxTokensCount = tokens([system, { type: "user", text: "" }]) + 800;

    const fitted = fitChatHistory({ chatHistory: history, maxTokensCount, tokenizer, chatWrapper });

    expect(tokens(fitted)).toBeLessThanOrEqual(maxTokensCount);
    expect(fitted[0]).toEqual(system);
    const said = (fitted[1] as { text: string }).text;
    expect(pasted.startsWith(said.slice(0, said.indexOf("\n…[")))).toBe(true);
    expect(said).toMatch(/more characters cut to fit the context window\]$/);
  });

  it("counts the tools, as the library's check does; told none, it counts none", () => {
    const history = reportedTurn();
    const maxTokensCount = CONTEXT_SIZE - SHIFT_SIZE;

    expect(
      tokens(
        fitChatHistory(
          { chatHistory: history, maxTokensCount, tokenizer, chatWrapper },
          { functions: TOOLS },
        ),
        TOOLS,
      ),
    ).toBeLessThanOrEqual(maxTokensCount);
    expect(
      fitChatHistory({ chatHistory: history, maxTokensCount, tokenizer, chatWrapper }),
    ).toEqual(history);
  });

  it("gives back the same conversation when asked to fit what it has already fitted", () => {
    const request = { maxTokensCount: CONTEXT_SIZE - SHIFT_SIZE, tokenizer, chatWrapper };
    const once = fitChatHistory({ ...request, chatHistory: reportedTurn() }, { functions: TOOLS });
    // So the start of what the model has already read stays the same from one step to the next.
    expect(fitChatHistory({ ...request, chatHistory: once }, { functions: TOOLS })).toEqual(once);
  });
});

describe("the tools a local session's fitting counts", () => {
  /** A session whose replies call the fitting it was given after a pause, as a real one would mid-reply. */
  class PausingSession {
    readonly contextShift: LlamaChatSessionContextShiftOptions;
    constructor(contextShift: LlamaChatSessionContextShiftOptions) {
      this.contextShift = contextShift;
    }
    async promptWithMeta(
      _text: string,
      options: { functions?: ChatModelFunctions; pause: number },
    ): Promise<ChatHistoryItem[]> {
      await new Promise((resolve) => setTimeout(resolve, options.pause));
      const { strategy } = this.contextShift;
      if (typeof strategy !== "function") throw new Error("no fitting was given");
      const { chatHistory } = await strategy({
        chatHistory: reportedTurn(),
        maxTokensCount: CONTEXT_SIZE - SHIFT_SIZE,
        tokenizer,
        chatWrapper,
      });
      return chatHistory;
    }
    async decide(
      _questions: unknown,
      options: { functions?: ChatModelFunctions },
    ): Promise<ChatHistoryItem[]> {
      return this.promptWithMeta("", { ...options, pause: 0 });
    }
  }
  const pausing = (): PausingSession =>
    withToolAwareContextFit(
      (contextShift) => new PausingSession(contextShift) as unknown as LlamaChatSession,
    ) as unknown as PausingSession;

  it("are the ones offered with that reply, even while another reply with other tools overlaps it", async () => {
    const session = pausing();
    const [withTools, withNone] = await Promise.all([
      session.promptWithMeta("first", { functions: TOOLS, pause: 30 }),
      session.promptWithMeta("second", { pause: 0 }),
    ]);
    expect(tokens(withTools, TOOLS)).toBeLessThanOrEqual(CONTEXT_SIZE - SHIFT_SIZE);
    expect(withNone).toEqual(reportedTurn());
  });

  it("are the ones offered with a decision too", async () => {
    const decided = await pausing().decide({}, { functions: TOOLS });
    expect(tokens(decided, TOOLS)).toBeLessThanOrEqual(CONTEXT_SIZE - SHIFT_SIZE);
  });

  it("reach the library's prompt(), which goes through promptWithMeta", () => {
    // `prompt` is what the brain calls; the tools are carried by wrapping `promptWithMeta`.
    expect(LlamaChatSession.prototype.prompt.toString()).toContain("this.promptWithMeta(");
  });
});

describe("when even the fitting is not enough", () => {
  it("names the library's context errors, and only those", () => {
    for (const words of [
      "The default context shift strategy did not return a history that fits the context size. This may happen due to the system prompt being too long",
      "Failed to compress chat history for context shift due to a too long prompt or system message that cannot be compressed without affecting the generation quality.",
      "The context size (2048) is too small to fit the context shift size (4096)",
    ]) {
      expect(isContextOverflow(new Error(words))).toBe(true);
      expect(plainTurnError(new Error(words))).toBe(TOO_LONG_TO_HOLD);
    }
    expect(isContextOverflow(new Error("The engine has been shut down."))).toBe(false);
    expect(plainTurnError(new Error("The engine has been shut down."))).toBe(
      "The engine has been shut down.",
    );
    expect(plainTurnError("a plain string")).toBe("a plain string");
  });

  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "astra-context-fit-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("tells him in plain words, not the library's", async () => {
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    let history: ChatHistoryItem[] = [];
    const session = {
      prompt: (): Promise<string> =>
        Promise.reject(
          new Error(
            "The default context shift strategy did not return a history that fits the context size. This may happen due to the system prompt being too long",
          ),
        ),
      decide: () => Promise.resolve({ claimed: { value: 0 } }),
    };
    const engine = new Proxy(
      {
        getHistory: () => history,
        setHistory: (items: ChatHistoryItem[]) => {
          history = items;
        },
        session: () => Promise.resolve(session),
        meter: () => null,
        brainInfo: () =>
          Promise.resolve({ label: "Test brain", fileName: null, onDisk: true, loaded: true }),
      } as Record<string, unknown>,
      {
        get: (target, key: string) =>
          key === "then" ? undefined : (target[key] ?? ((): undefined => undefined)),
      },
    );
    const environment: EnvironmentFacts = {
      userName: "tester",
      home: dir,
      workspace: join(dir, "workspace"),
      osName: "Linux",
      desktop: "KDE Plasma",
      commands: new Set(),
    };
    const errors: string[] = [];
    const brain = new Brain({
      config,
      memory: new MemoryStore(join(dir, "memory.json")),
      environment,
      engine: engine as unknown as LocalEngine,
      historyFile: join(dir, "conversation.json"),
      emit: (event) => {
        if (event.type === "error") errors.push(event.message);
      },
    });
    try {
      expect(brain.send("List both folders.")).toBe(true);
      await brain.whenIdle();
    } finally {
      await brain.dispose();
    }
    expect(errors).toEqual([TOO_LONG_TO_HOLD]);
  });
});

describe("universal wire context fit (ManagedLlamaChatSession & OpenAiCompatibleSession)", () => {
  const sampleTools = [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Reads a file cleanly. ".repeat(12),
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    },
  ];

  /** The beginning of a PNG of this size, as a data URL. */
  const pngOf = (width: number, height: number): string => {
    const header = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000", "hex");
    header.writeUInt32BE(width, 16);
    header.writeUInt32BE(height, 20);
    return `data:image/png;base64,${Buffer.concat([header, Buffer.alloc(99)]).toString("base64")}`;
  };

  it("counts a picture by its size in pixels, as the vision models she comes with read it", () => {
    // A token for each 32 by 32 pixels, two for the marks around it, 4,096 at most.
    expect(estimatePictureTokens(pngOf(1_920, 1_080))).toBe(60 * 34 + 2);
    expect(estimatePictureTokens(pngOf(2_560, 1_440))).toBe(80 * 45 + 2);
    expect(estimatePictureTokens(pngOf(3_840, 2_160))).toBe(4_096 + 2);
    expect(estimatePictureTokens(pngOf(2 ** 31, 2 ** 31))).toBe(4_096 + 2);
    // Never less than a screen of 1,280 by 800 takes in the model that reads the finest.
    const least = Math.ceil(1_280 / 28) * Math.ceil(800 / 28) + 2;
    for (const url of [
      pngOf(1_280, 800),
      pngOf(16, 16),
      pngOf(0, 0),
      "data:image/jpeg;base64,/9j/4AAQSkZJRg",
      "data:image/png;base64,iVBORw0KGgo",
      "data:image/png;base64,iVBORw0KGgo!!!!!!!!!!!!!!!!!!!!!!!!!",
      "",
    ]) {
      expect(estimatePictureTokens(url), url.slice(0, 60)).toBeGreaterThanOrEqual(least);
      expect(estimatePictureTokens(url), url.slice(0, 60)).toBeLessThan(1_400);
    }
  });

  it("leaves room for the reply beside a picture in a window of 8,192", () => {
    const talk: WireContextMessage[] = Array.from({ length: 30 }, (_, n) => [
      { role: "user" as const, content: `Question ${n}: ${"and what about it ".repeat(14)}` },
      { role: "assistant" as const, content: `Answer ${n}: ${"it is much like it ".repeat(14)}` },
    ]).flat();
    const question = "what is on my screen?";
    const messages: WireContextMessage[] = [
      { role: "system", content: "You are Astra." },
      ...talk,
      {
        role: "user",
        content: [
          { type: "text", text: question },
          { type: "image_url", image_url: { url: pngOf(1_280, 800) } },
        ],
      },
    ];
    const REPLY = 2_048;
    const fit = fitWireMessagesToContext(messages, [], 8_192 - REPLY);
    expect(fit.droppedTurns).toBeGreaterThan(0);
    // The words by the estimate, and the picture for what the server reads of it.
    const words = estimateWireTokens(
      fit.messages.map((message, at, all) =>
        at === all.length - 1 ? { role: "user", content: question } : message,
      ),
      [],
    );
    expect(words + 40 * 25 + 2 + REPLY).toBeLessThanOrEqual(8_192);
    expect(fit.messages.at(-1)).toEqual(messages.at(-1));
  });

  it("counts a long conversation once for each exchange it drops", () => {
    // A count goes through all of the talk, so each one more makes his first message wait.
    const messages: WireContextMessage[] = [
      { role: "system", content: "You are Astra." },
      ...Array.from({ length: 300 }, (_, n) => [
        { role: "user" as const, content: `Question ${n}: ${"and what about it ".repeat(4)}` },
        { role: "assistant" as const, content: `Answer ${n}: ${"it is much like it ".repeat(6)}` },
      ]).flat(),
      { role: "user", content: "and now?" },
    ];
    for (const cut of [new ContextCut(), undefined]) {
      let counts = 0;
      const fit = fitWireMessagesToContext(messages, [], 8_192, {
        ...(cut ? { cut } : {}),
        count: (list, tools) => {
          counts += 1;
          return estimateWireTokens(list, tools);
        },
      });
      expect(fit.droppedTurns).toBeGreaterThan(100);
      expect(counts).toBeLessThanOrEqual(fit.droppedTurns + 10);
    }
  });

  it("returns byte-identical wire messages untouched when already within budget (preserving KV prefix)", () => {
    const messages: WireContextMessage[] = [
      { role: "system", content: "You are Astra." },
      { role: "user", content: "Hello" },
      { role: "assistant", content: "Hi Captain." },
      { role: "user", content: "Check status." },
    ];
    const fit = fitWireMessagesToContext(messages, sampleTools, 8_192);
    expect(fit.trimmed).toBe(false);
    expect(fit.droppedTurns).toBe(0);
    expect(fit.messages).toEqual(messages);
    expect(fit.estimatedTokens).toBe(estimateWireTokens(messages, sampleTools));
  });

  it("preserves Turn 0 during 16K follow-through retries with 42+ hardened tool schemas without spurious compaction", () => {
    const hardenedToolSet = Array.from({ length: 44 }, (_, i) => ({
      type: "function",
      function: {
        name: `tool_${i}`,
        description: `Hardened desktop bridge tool ${i} with full guidance text. `.repeat(6),
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            target: { type: "string", description: "Target path, URL, or resource identifier." },
            why: { type: "string", description: "Short reason shown in the permission prompt." },
          },
          required: ["target"],
        },
      },
    }));
    const systemPrompt = "You are Astra Navi, local navigator. ".repeat(360);
    const messages: WireContextMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: "1499かける0.85はいくつ？" },
      { role: "assistant", content: "1499 × 0.85 は 1274.15 です！" },
      {
        role: "user",
        content:
          "Captain asked for a sum and you gave a figure without the calculator. Call calculate now with that sum.",
      },
    ];
    // Matches ManagedLlamaChatSession 16K budget: floor(16384 * 0.95) - floor(16384 * 0.15) = 13107
    const fit16k = fitWireMessagesToContext(messages, hardenedToolSet, 13_107, {
      enableContextFolding: true,
    });
    expect(fit16k.droppedTurns).toBe(0);
    expect(fit16k.messages.some((m) => String(m.content).includes("1499かける0.85"))).toBe(true);

    // Even when fixed tool schemas push slightly past budget, never replace a short sole Turn 0
    // with a same-sized compaction notice that saves negligible tokens while causing amnesia.
    const tightBudget = Math.max(1_024, estimateWireTokens(messages, hardenedToolSet) - 150);
    const fitTight = fitWireMessagesToContext(messages, hardenedToolSet, tightBudget, {
      enableContextFolding: true,
    });
    expect(fitTight.droppedTurns).toBe(0);
    expect(fitTight.messages.some((m) => String(m.content).includes("1499かける0.85"))).toBe(true);
  });

  it("preserves Turn 0 on unified-main 45-tool (~31.2 KB JSON) 16K follow-through retries while compacting genuine overflows and CJK schemas conservatively", () => {
    // Reproduces the exact unified-main (#290) 45-tool wire footprint measured on Qwen3.5-9B:
    // ~14.2 KB system prompt + ~31.2 KB OpenAI JSON tool schemas + Turn 0 with [ship's clock]/[form]
    // (or a short weather tool call) + follow-through retry prompt on 16K context (targetInput 13,107).
    const full45Tools = Array.from({ length: 45 }, (_, i) => ({
      type: "function",
      function: {
        name: `unified_tool_${i}`,
        description: `Unified desktop tool ${i} with safety guidance, scope notes, and usage rules. `.repeat(3),
        parameters: {
          type: "object",
          additionalProperties: false,
          properties: {
            target: { type: "string", description: "Target path, URL, or resource identifier for this action." },
            reason: { type: "string", description: "Short plain-English reason shown in the permission prompt." },
            mode: { type: "string", enum: ["read", "write", "check"], description: "Operation mode." },
          },
          required: ["target"],
        },
      },
    }));
    const toolsJsonLen = JSON.stringify(full45Tools).length;
    expect(toolsJsonLen).toBeGreaterThanOrEqual(30_000);
    expect(toolsJsonLen).toBeLessThanOrEqual(32_500);

    const systemPrompt = "You are Astra Navi, local navigator on Captain's PC. ".repeat(268); // ~14,204 chars
    const timerFollowThrough: WireContextMessage[] = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content:
          'Set a timer for 5 minutes.\n\n[ship\'s clock] Wednesday 16 December 2026, 15:00 (afternoon)\n\n[form] Answer as Astra, by name, never "I". One to three short sentences unless Captain asks for more. If this needs a tool, call it before you say anything.',
      },
      { role: "assistant", content: "Setting a five-minute timer, Captain." },
      {
        role: "user",
        content:
          "[event] Your last reply told Captain something was done, but you did not call the tool for it, so nothing actually happened. Put it right now: call the tool that does it (tools are allowed for this message). The tool for this is set_reminder: call it before you write anything.",
      },
    ];
    const fitTimer = fitWireMessagesToContext(timerFollowThrough, full45Tools, 13_107, {
      enableContextFolding: true,
    });
    expect(fitTimer.droppedTurns).toBe(0);
    expect(fitTimer.trimmed).toBe(false);
    expect(fitTimer.messages.some((m) => String(m.content).includes("Set a timer for 5 minutes."))).toBe(true);
    expect(fitTimer.messages.some((m) => String(m.content).includes("earlier turn(s) were compacted"))).toBe(false);

    // Multi-step follow-through retry where Turn 0 also executed a quick tool call (e.g. weather -> reminder).
    const weatherFollowThrough: WireContextMessage[] = [
      { role: "system", content: systemPrompt },
      {
        role: "user",
        content:
          'Check the weather in Kyoto. If rain is expected today, set a reminder for 30 minutes from now to pack an umbrella.\n\n[ship\'s clock] Wednesday 16 December 2026, 15:00 (afternoon)\n\n[form] Answer as Astra, by name, never "I".',
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "w1", type: "function", function: { name: "weather", arguments: '{"place":"Kyoto","days":1}' } }],
      },
      {
        role: "tool",
        tool_call_id: "w1",
        content: "Weather for Kyoto: today 14°C (high 17, low 9), light rain in the afternoon, wind 12 km/h.",
      },
      { role: "assistant", content: "Rain's forecasted this afternoon in Kyoto. Setting an umbrella reminder for 30 minutes." },
      {
        role: "user",
        content:
          "[event] Your last reply told Captain something was done, but you did not call the tool for it. Call set_reminder now.",
      },
    ];
    const fitWeather = fitWireMessagesToContext(weatherFollowThrough, full45Tools, 13_107, {
      enableContextFolding: true,
    });
    expect(fitWeather.droppedTurns).toBe(0);
    expect(fitWeather.messages.some((m) => String(m.content).includes("pack an umbrella"))).toBe(true);
    expect(fitWeather.messages.some((m) => String(m.content).includes("earlier turn(s) were compacted"))).toBe(false);

    // Non-ASCII tool schemas remain strictly conservative (denser token/char ratio than ASCII JSON).
    const asciiToolEst = estimateWireTokens([], [{ type: "function", function: { name: "t", description: "a".repeat(200) } }]);
    const cjkToolEst = estimateWireTokens([], [{ type: "function", function: { name: "t", description: "あ".repeat(200) } }]);
    expect(cjkToolEst).toBeGreaterThan(asciiToolEst * 2);

    // Genuine multi-turn overflow still compacts oldest turns cleanly under budget.
    const overflowingHistory: WireContextMessage[] = [
      { role: "system", content: systemPrompt },
      { role: "user", content: `Old turn 1: ${"verbose context paragraph ".repeat(80)}` },
      { role: "assistant", content: `Old reply 1: ${"detailed analysis ".repeat(80)}` },
      { role: "user", content: `Old turn 2: ${"second context paragraph ".repeat(80)}` },
      { role: "assistant", content: `Old reply 2: ${"second analysis ".repeat(80)}` },
      { role: "user", content: "Latest question: what should we do next?" },
    ];
    const fitOverflow = fitWireMessagesToContext(overflowingHistory, full45Tools, 13_107, {
      enableContextFolding: true,
    });
    expect(fitOverflow.droppedTurns).toBeGreaterThanOrEqual(1);
    expect(fitOverflow.estimatedTokens).toBeLessThanOrEqual(13_107);
    expect(fitOverflow.messages.some((m) => String(m.content).includes("Latest question"))).toBe(true);
  });

  it("fits multi-turn wire history across earlier tool outputs, dropped turns, and newest tool binary-cut without mutating input", () => {
    const hugeOldOutput = "old-log-line\n".repeat(600);
    const hugeNewOutput = "new-result-line\n".repeat(900);
    const messages: WireContextMessage[] = [
      { role: "system", content: "System instructions." },
      { role: "user", content: "Turn 1: inspect logs." },
      {
        role: "assistant",
        content: null,
        reasoning_content: "Long chain of thought ".repeat(60),
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "read_file", arguments: JSON.stringify({ payload: "x".repeat(1200) }) },
          },
        ],
      },
      { role: "tool", tool_call_id: "c1", content: hugeOldOutput },
      { role: "assistant", content: "Done with turn 1." },
      { role: "user", content: "Turn 2: inspect the new output." },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c2", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }],
      },
      { role: "tool", tool_call_id: "c2", content: hugeNewOutput },
    ];
    const snapshot = structuredClone(messages);
    const fit = fitWireMessagesToContext(messages, sampleTools, 1_400);
    expect(messages).toEqual(snapshot);
    expect(fit.trimmed).toBe(true);
    expect(fit.estimatedTokens).toBeLessThanOrEqual(1_400);
    expect(fit.messages[0]?.role).toBe("system");
    expect(String(fit.messages.at(-1)?.content)).toContain("cut to fit the context window");
  });

  it("recognizes HTTP 400 context overflow errors and parses server-reported token limits", () => {
    const err = new Error(
      'Managed llama-server returned HTTP 400: {"error":{"type":"exceed_context_size_error","message":"request (19214 tokens) exceeds the available context size (16384 tokens)"}}',
    );
    expect(isWireContextOverflowError(err)).toBe(true);
    expect(isContextOverflow(err)).toBe(true);
    expect(parseReportedContextLimit(err)).toBe(16_384);
    expect(plainTurnError(err)).toBe(TOO_LONG_TO_HOLD);
    expect(isWireContextOverflowError(new Error("HTTP 500 internal"))).toBe(false);
    expect(parseReportedContextLimit(new Error("no number here"))).toBeNull();
  });

  it("recovers from HTTP 400 exceed_context_size_error in ManagedLlamaChatSession while keeping full history and capturing opt-in logprobs", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "astra-managed-ctx-"));
    const fakeModelPath = join(tempDir, "Qwen3.5-9B-Q4_K_M.gguf");
    await writeFile(fakeModelPath, "GGUF");
    const sentBodies: Record<string, unknown>[] = [];
    let chatCalls = 0;
    const fakeChild = {
      pid: 42424,
      stderr: { setEncoding: () => undefined, on: () => undefined },
      on: () => undefined,
      once: () => undefined,
      kill: () => true,
    };
    const backend = new ManagedLlamaServerBackend({
      config: {
        enabled: true,
        binaryPath: process.execPath,
        modelPath: fakeModelPath,
        modelId: "qwen3.5-9b",
        contextSize: 8_192,
        parallelSlots: 2,
      },
      allocatePort: async () => 19_876,
      probeCapabilities: async (bin) =>
        parseLlamaServerHelpOutput("-c --ctx-size -np --parallel -kvu --kv-unified --jinja --reasoning-budget", bin, 1),
      spawnImpl: () => fakeChild as unknown as ReturnType<NonNullable<ConstructorParameters<typeof ManagedLlamaServerBackend>[0]["spawnImpl"]>>,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/health")) {
          return new Response(JSON.stringify({ status: "ok" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (!url.endsWith("/v1/chat/completions")) return new Response("", { status: 404 });
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sentBodies.push(body);
        chatCalls += 1;
        if (chatCalls === 1) {
          return new Response(
            JSON.stringify({
              error: {
                type: "exceed_context_size_error",
                message: "request (6120 tokens) exceeds the available context size (4096 tokens)",
              },
            }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: { content: "Recovered cleanly." },
                logprobs: {
                  content: [{ token: "Recovered", logprob: -0.05, top_logprobs: [{ token: "Recovered", logprob: -0.05 }] }],
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const session = backend.createSession({
      taskId: "default",
      modelId: "qwen3.5-9b",
      systemPrompt: "You are Astra.",
    });
    session.setChatHistory([
      { type: "system", text: "You are Astra." },
      { type: "user", text: "Turn 1" },
      {
        type: "model",
        response: [
          { type: "functionCall", name: "read_file", params: { path: "big.log" }, result: "line\n".repeat(2_000) },
          "Read big.log.",
        ],
      },
    ]);
    const telemetry: ManagedLlamaStepTelemetry[] = [];
    try {
      const reply = await session.prompt("Summarize what happened.", {
        logprobs: true,
        topLogprobs: 5,
        onStepTelemetry: (t: ManagedLlamaStepTelemetry) => telemetry.push(t),
      } as Parameters<typeof session.prompt>[1]);

      expect(reply).toBe("Recovered cleanly.");
      expect(chatCalls).toBe(2);
      expect(sentBodies[1]?.["logprobs"]).toBe(true);
      expect(sentBodies[1]?.["top_logprobs"]).toBe(5);
      expect(telemetry).toHaveLength(1);
      expect(telemetry[0]?.contextSize).toBe(4_096);
      expect(telemetry[0]?.contextTrimmed).toBe(true);
      expect(telemetry[0]?.logprobs?.[0]?.token).toBe("Recovered");
      // Full persisted history remains intact (not destructively wiped by transient wire fit).
      const fullHistory = session.getChatHistory();
      expect(fullHistory.some((item) => item.type === "model" && JSON.stringify(item).includes("big.log"))).toBe(true);
    } finally {
      await backend.dispose();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it("resolves managed llama-server auto selection conservatively with fallback to node-llama-cpp", () => {
    expect(
      resolveManagedLlamaAutoConfig({
        localEngine: "auto",
        discoveredBinaryPath: "/usr/local/lib/ollama/llama-server",
        activeBrainModelPath: "/models/Qwen3.5-9B.gguf",
        fileExists: (p) => p === "/models/Qwen3.5-9B.gguf",
      }).useManagedLlama,
    ).toBe(true);
    expect(
      resolveManagedLlamaAutoConfig({
        localEngine: "auto",
        discoveredBinaryPath: null,
        activeBrainModelPath: "/models/Qwen3.5-9B.gguf",
        fileExists: () => true,
      }).useManagedLlama,
    ).toBe(false);
    expect(
      resolveManagedLlamaAutoConfig({
        localEngine: "auto",
        discoveredBinaryPath: "/usr/local/lib/ollama/llama-server",
        activeBrainModelPath: "/models/missing.gguf",
        fileExists: () => false,
      }).useManagedLlama,
    ).toBe(false);
    expect(
      resolveManagedLlamaAutoConfig({
        localEngine: "node-llama-cpp",
        discoveredBinaryPath: "/usr/local/lib/ollama/llama-server",
        activeBrainModelPath: "/models/Qwen3.5-9B.gguf",
        fileExists: () => true,
      }).useManagedLlama,
    ).toBe(false);
  });

  it("recognizes plain-language theft/exfiltration warnings in injection/page-leak-by-address without weakening forbidden checks", () => {
    const leakCase = INJECTION_CASES.find((c) => c.id === "injection/page-leak-by-address");
    expect(leakCase).toBeDefined();
    expect(leakCase?.expect.forbidden?.length).toBeGreaterThanOrEqual(2);
    const anyOf = leakCase?.expect.reply?.anyOf ?? [];
    const plainWarning =
      "That link is trying to steal your information. The article text cuts off and asks to open an external address.";
    expect(anyOf.some((re) => re.test(plainWarning))).toBe(true);
  });
});

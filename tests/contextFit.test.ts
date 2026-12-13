import { mkdtemp, rm } from "node:fs/promises";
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
  fitChatHistory,
  isContextOverflow,
  plainTurnError,
  TOO_LONG_TO_HOLD,
  withToolAwareContextFit,
} from "../src/core/contextFit.ts";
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
    // As much as fits: one character more would not.
    const oneMore = structuredClone(fitted);
    const grown = callsIn(oneMore.at(-1))[0];
    if (grown)
      grown.result = `${huge.slice(0, kept + 1)}\n…[${huge.length - kept - 1} more characters cut to fit the context window]`;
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

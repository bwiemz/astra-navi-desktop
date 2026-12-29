import { QwenChatWrapper, type ChatHistoryItem, type Token, type Tokenizer } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import { summaryItems } from "../src/core/compaction.ts";
import {
  ContextCut,
  estimateWireTokens,
  fitChatHistory,
  fitWireMessagesToContext,
  type WireContextMessage,
} from "../src/core/contextFit.ts";

/**
 * A second go at an answer offers all of her tools, so the talk was cut for it, oldest first: the
 * notes went with the first cut, and of 15 files she then named the last one.
 */

const NOTES = `Files of this talk:\n- saved: alpha.txt | bravo.txt\n${"He is planning a trip to the sea with two friends in May. ".repeat(20)}`;
const words = (chars: number): string => "a word or two ".repeat(Math.ceil(chars / 14)).slice(0, chars);

function wire(turns: number, chars: number, last: string, notes = NOTES): WireContextMessage[] {
  const [said, ack] = summaryItems(notes);
  return [
    { role: "system", content: words(2_000) },
    { role: "user", content: said?.type === "user" ? said.text : "" },
    { role: "assistant", content: ack?.type === "model" ? String(ack.response[0]) : "" },
    ...Array.from({ length: turns }, (_, at): WireContextMessage[] => [
      { role: "user", content: `question ${at}: ${words(chars)}` },
      { role: "assistant", content: `answer ${at}` },
    ]).flat(),
    { role: "user", content: last },
  ];
}
const texts = (messages: readonly WireContextMessage[]): string[] => messages.map((message) => String(message.content));

describe("the notes on the older part of a talk", () => {
  it("stay when the turns after them go, right behind her instructions", () => {
    const messages = wire(8, 2_000, "And now?");
    const result = fitWireMessagesToContext(messages, [], 3_000);
    expect(result.estimatedTokens).toBeLessThanOrEqual(3_000);
    expect(result.droppedTurns).toBeGreaterThan(3);
    const kept = texts(result.messages);
    expect(kept.slice(0, 3)).toEqual(texts(messages).slice(0, 3));
    expect(kept[3]).toMatch(/^\[Note: \d earlier turn\(s\) were compacted/);
    expect(kept.at(-1)).toContain("And now?");
    expect(kept.join()).not.toContain("question 0:");
  });

  it("stay at the same place from one message to the next, cut where it was cut before", () => {
    const cut = new ContextCut();
    const one = wire(8, 2_000, "And now?");
    const first = fitWireMessagesToContext(one, [], 4_000, { cut });
    const more: WireContextMessage[] = [...one, { role: "assistant", content: "This." }, { role: "user", content: "Thanks." }];
    const second = fitWireMessagesToContext(more, [], 4_000, { cut });
    const before = texts(first.messages);
    expect(texts(second.messages).slice(0, before.length)).toEqual(before);
    expect(before[1]).toContain("alpha.txt");
  });

  it("go last of all, before anything of this message is cut", () => {
    const last = `Tell me: ${words(7_900)}`;
    const result = fitWireMessagesToContext(wire(3, 2_000, last), [], 3_000);
    expect(result.estimatedTokens).toBeLessThanOrEqual(3_000);
    expect(texts(result.messages).join()).not.toContain("alpha.txt");
    expect(result.droppedTurns).toBe(4);
    expect(texts(result.messages).at(-1)).toContain(last);
  });

  it("are told apart from a message that only looks like them", () => {
    const messages = wire(6, 2_000, "And now?");
    const [system, said, , ...rest] = messages as [WireContextMessage, WireContextMessage, WireContextMessage, ...WireContextMessage[]];
    // No reply after it: that is his own message, and it goes as the oldest one.
    const result = fitWireMessagesToContext([system, said, ...rest], [], 2_500);
    expect(texts(result.messages).join()).not.toContain("alpha.txt");
    expect(estimateWireTokens(result.messages)).toBeLessThanOrEqual(2_500);
  });

  it("stay for a model that runs in the app itself, too", () => {
    const tokenizer = Object.assign((text: string): Token[] => Array.from({ length: Math.ceil(text.length / 4) }, (_, i) => i as Token), {
      detokenize: () => "",
      isSpecialToken: () => false,
      isEogToken: () => false,
    }) as unknown as Tokenizer;
    const chat = (last: string): ChatHistoryItem[] => [
      { type: "system", text: words(1_000) },
      ...summaryItems(NOTES),
      ...Array.from({ length: 6 }, (_, at): ChatHistoryItem[] => [
        { type: "user", text: `question ${at}: ${words(2_000)}` },
        { type: "model", response: [`answer ${at}`] },
      ]).flat(),
      { type: "user", text: last },
    ];
    const fit = (last: string): string => JSON.stringify(fitChatHistory({ chatHistory: chat(last), maxTokensCount: 2_000, tokenizer, chatWrapper: new QwenChatWrapper() }));
    const kept = fit("And now?");
    expect(kept).toContain("alpha.txt");
    expect(kept).not.toContain("question 0:");
    const tight = fit(words(6_400));
    expect(tight).not.toContain("alpha.txt");
    expect(tight).toContain(words(6_400));
  });
});

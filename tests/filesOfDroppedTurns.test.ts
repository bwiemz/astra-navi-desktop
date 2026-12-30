import { QwenChatWrapper, type ChatHistoryItem, type Token, type Tokenizer } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import { summaryItems } from "../src/core/compaction.ts";
import {
  ContextCut,
  estimateTextTokens,
  estimateWireTokens,
  fitChatHistory,
  fitWireMessagesToContext,
  withoutDroppedNotice,
  type WireContextFitOptions,
  type WireContextMessage,
} from "../src/core/contextFit.ts";
import { foldWireSubTrajectories } from "../src/core/contextFolding.ts";
import { shortExchange } from "../src/core/lastExchange.ts";
import { historyToWireMessages } from "../src/core/llamaServerBackend/wireAndThinking.ts";

/**
 * In a talk of 15 files his next message came before the notes on the older part were written, each
 * time. The oldest exchanges were cut off the request, and she named 9 of 12 saved files and 2 of 3
 * declined ones, and said of three that they had never come up. The app knew them all.
 */

const HOME = "/home/alex";
const NAMES = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar".split(" ");
const isNo = (at: number): boolean => at % 5 === 1;
const pathOf = (at: number): string => `${HOME}/${at % 3 === 2 ? "Desktop/" : ""}${NAMES[at] ?? ""}.txt`;
const words = (chars: number): string => "a word or two ".repeat(Math.ceil(chars / 14)).slice(0, chars);
const LAST = "Which files did you save for me in this talk, and which ones did I say no to?";

function exchange(at: number, chars = 1_500): ChatHistoryItem[] {
  const path = pathOf(at);
  return [
    { type: "user", text: `Save ${NAMES[at] ?? ""}.txt: ${words(chars)}` },
    {
      type: "model",
      response: [
        {
          type: "functionCall",
          name: "write_file",
          params: { path, content: words(chars) },
          result: isNo(at) ? "The user said no to this." : `Saved ${path} (${chars} characters).`,
        },
        isNo(at) ? "All right, I leave it." : "Saved.",
      ],
    },
  ];
}
const talk = (from = 0, to = NAMES.length): ChatHistoryItem[] => NAMES.slice(from, to).flatMap((_, i) => exchange(from + i));
const wire = (items: readonly ChatHistoryItem[], last = LAST): WireContextMessage[] =>
  historyToWireMessages(words(2_000), [...items, { type: "user", text: last }]);
const fit = (messages: readonly WireContextMessage[], most: number, options?: WireContextFitOptions): ReturnType<typeof fitWireMessagesToContext> =>
  fitWireMessagesToContext(messages, [], most, options);
const texts = (messages: readonly WireContextMessage[]): string[] => messages.map((message) => String(message.content));
/** The note on what was dropped, up to the message it stands before. */
const noteIn = (messages: readonly WireContextMessage[]): string => {
  const text = texts(messages).find((one) => one.startsWith("[Note:")) ?? "";
  return text.slice(0, text.length - withoutDroppedNotice(text).length);
};
/** What stands in a request about a file: in the note, or in the call itself. */
const named = (messages: readonly WireContextMessage[]): string => `${noteIn(messages)}\n${JSON.stringify(messages.map((one) => one.tool_calls ?? null))}`;

describe("the files of the turns that a request has no room for", () => {
  it("are named with the note on them, saved and declined ones apart", () => {
    const { messages, estimatedTokens, droppedTurns } = fit(wire(talk()), 4_000);
    expect(estimatedTokens).toBeLessThanOrEqual(4_000);
    expect(droppedTurns).toBeGreaterThan(5);
    const note = noteIn(messages);
    expect(note).toContain(`- saved, in ${HOME}: alpha.txt\n- not saved, declined by the user, in ${HOME}: bravo.txt\n- saved, in ${HOME}/Desktop: charlie.txt`);
    for (const name of NAMES) expect(named(messages), name).toContain(`${name}.txt`);
    expect(note.match(/alpha\.txt/g)).toHaveLength(1);
    expect(texts(messages).at(-1)).toBe(LAST);
  });

  it("keep their place while the cut stays where it was, so nothing is read again", () => {
    const cut = new ContextCut();
    const first = fit(wire(talk()), 6_000, { cut });
    const next = [...wire(talk()), { role: "assistant" as const, content: "These." }, { role: "user" as const, content: "Thanks." }];
    const second = fit(next, 6_000, { cut });
    const before = texts(first.messages);
    expect(noteIn(first.messages)).toContain("alpha.txt");
    expect(texts(second.messages).slice(0, before.length)).toEqual(before);
  });

  it("are only those that the notes ahead do not name, and all of them once the notes go", () => {
    const list = `Files of this talk, oldest first, as the app recorded them:\n- saved, in ${HOME}: alpha.txt\n- not saved, declined by the user, in ${HOME}: bravo.txt`;
    const items = [...summaryItems(`${list}\nHe is planning a trip to the sea.`), ...talk(2)];
    const kept = fit(wire(items), 4_000).messages;
    expect(texts(kept)[1]).toContain("alpha.txt");
    expect(noteIn(kept)).toContain("Files of those turns");
    expect(noteIn(kept)).toContain("charlie.txt");
    expect(noteIn(kept)).not.toContain("alpha.txt");
    const long = [...summaryItems(`${list}\n${"He is planning a trip to the sea with two friends in May. ".repeat(80)}`), ...talk(2)];
    const tight = fit(wire(long, `${LAST} ${words(1_500)}`), 2_000).messages;
    expect(texts(tight).join()).not.toContain("trip to the sea");
    expect(noteIn(tight)).toMatch(/alpha\.txt[\s\S]*bravo\.txt[\s\S]*charlie\.txt/);
  });

  it("go before a word of his message is cut", () => {
    const last = `Tell me: ${words(6_400)}`;
    const { messages, estimatedTokens } = fit(wire(talk(), last), 2_460);
    expect(estimatedTokens).toBeLessThanOrEqual(2_460);
    expect(texts(messages).at(-1)).toContain(last);
    expect(texts(messages).join()).not.toContain("alpha.txt");
  });

  it("take no more than a small part of the room, the first and the newest of many", () => {
    const many = Array.from({ length: 300 }, (_, at): ChatHistoryItem[] => [
      { type: "user", text: "And this one." },
      { type: "model", response: [{ type: "functionCall", name: "write_file", params: { path: `${HOME}/notes-${at}.txt` }, result: `Saved ${HOME}/notes-${at}.txt (5 characters).` }, "Saved."] },
    ]).flat();
    const { messages, estimatedTokens } = fit(wire(many), 4_000);
    expect(estimatedTokens).toBeLessThanOrEqual(4_000);
    const note = noteIn(messages);
    expect(estimateTextTokens(note)).toBeLessThan(450);
    expect(note).toMatch(/notes-0\.txt \| notes-1\.txt \| notes-2\.txt\n- \(\d+ more, not listed\)/);
  });

  it("are not lost when a request that was cut is cut once more", () => {
    const once = fit(wire(talk()), 6_000).messages;
    const twice = fit(once, 3_000).messages;
    for (const name of NAMES) expect(named(twice), name).toContain(`${name}.txt`);
  });

  it("are still told from a call whose long text went: which one he declined is said nowhere else", () => {
    const messages = wire([...exchange(1, 6_000), ...exchange(2, 200)]);
    const { messages: kept, droppedTurns } = fit(messages, 3_600);
    expect(droppedTurns).toBe(0);
    const params = JSON.parse(kept.flatMap((one) => one.tool_calls ?? [])[0]?.function.arguments ?? "{}") as Record<string, unknown>;
    expect(params).toEqual({ path: pathOf(1), _setAside: "long arguments set aside to fit the context window" });
  });

  it("change nothing where no file came up", () => {
    const chat = Array.from({ length: 12 }, (_, at): ChatHistoryItem[] => [
      { type: "user", text: `question ${at}: ${words(1_500)}` },
      { type: "model", response: [`answer ${at}`] },
    ]).flat();
    expect(noteIn(fit(wire(chat), 3_000).messages)).toMatch(/^\[Note: \d+ earlier turn\(s\) were compacted to stay within the model context window\.\]\n\n$/);
  });

  /**
   * On a real computer a talk about a file went on with "How much do points 1, 2 and 3 cost together?".
   * Beside her instructions and tools there was no room for the file, and with it went her answer that
   * gave the three costs. She asked whether he meant the knives.
   */
  describe("where the last one is too large for the rest of the room", () => {
    const LATER = "How much do points 1, 2 and 3 cost together?";
    const SAID = "Point 1 costs 540 euros, point 2 costs 720 euros and point 3 costs 110 euros.";
    const chat: ChatHistoryItem[] = [
      ...summaryItems("They talked about soup and about fish ladders."),
      { type: "user", text: "How do I sharpen a knife?" },
      { type: "model", response: [words(700)] },
      { type: "user", text: `What do points 1 to 5 of ${HOME}/yearly.txt say?` },
      {
        type: "model",
        response: [
          { type: "functionCall", name: "read_file", params: { path: `${HOME}/yearly.txt` }, result: words(9_000) },
          SAID,
        ],
      },
    ];

    /** Her instructions leave this many tokens for the talk. */
    const withRoom = (items: readonly ChatHistoryItem[], room: number, options?: WireContextFitOptions): WireContextMessage[] => {
      const messages = historyToWireMessages(words(8_000), [...items, { type: "user", text: LATER }]);
      return fit(messages, estimateWireTokens([...messages.slice(0, 3), ...messages.slice(-1)]) + room, options).messages;
    };

    it("keep what he asked and what she answered, and name the file", () => {
      const cut = new ContextCut();
      const messages = withRoom(chat, 160, { cut });
      expect(texts(messages)).toContain(SAID);
      expect(texts(messages).join("\n")).toContain("yearly.txt");
      expect(texts(messages).at(-1)).toBe(LATER);
      // Without the call she would take it that she can answer the next question without a look, too.
      expect(messages.map(({ role }) => role).join()).toBe("system,user,assistant,user,assistant,tool,assistant,user");
      expect(messages[4]?.tool_calls?.[0]?.function.arguments).toContain("yearly.txt");
      expect(texts(messages)[5]).toContain("read it again");
      expect(texts(withRoom(chat, 160, { cut }))).toEqual(texts(messages));
    });

    it("keep the beginning of a long answer, and go whole where not even that fits", () => {
      const long = [...chat.slice(0, -1), { type: "model" as const, response: [{ type: "functionCall" as const, name: "read_file", params: { path: `${HOME}/yearly.txt` }, result: words(9_000) }, `${SAID} ${words(6_000)}`] }];
      const messages = withRoom(long, 400);
      expect(texts(messages).at(-2)).toMatch(/^Point 1 costs 540 euros[^]*more characters cut to fit the context window\]$/);
      expect(JSON.stringify(messages[4]?.tool_calls)).toContain("yearly.txt");
      expect(JSON.stringify(withRoom(long, 100))).not.toContain("What do points 1 to 5");
    });

    /** On a real computer an answer she gave without a look went whole, and she knew nothing of points 1 to 3. */
    it("keep an answer that she gave without a look, too", () => {
      const told = [...chat.slice(0, -1), { type: "model" as const, response: [`${SAID} ${words(6_000)}`] }];
      const messages = withRoom(told, 400);
      expect(texts(messages).at(-3)).toContain("What do points 1 to 5");
      expect(texts(messages).at(-2)).toMatch(/^Point 1 costs 540 euros[^]*more characters cut to fit the context window\]$/);
    });

    /** She read "costs 9" where 920 was cut, and made the rest up. */
    it("are never cut through a figure or a word", () => {
      const lines = Array.from({ length: 200 }, (_, n) => `- Point ${n}: the garden gate, costs ${1000 + n} euros`);
      const sentences = Array.from({ length: 200 }, (_, n) => `Point ${n} costs ${1000 + n} euros.`);
      const spaced = Array.from({ length: 300 }, (_, n) => `point ${n} for 1 ${100 + n},50 euros`);
      const cutOf = (answer: string, room: number): string => {
        const told = [...chat.slice(0, -1), { type: "model" as const, response: [answer] }];
        const said = texts(withRoom(told, room)).at(-2) ?? "";
        expect(said).toContain("more characters cut to fit the context window]");
        return said.slice(0, said.lastIndexOf("\n…["));
      };
      const numbered = Array.from({ length: 200 }, (_, n) => `${n + 1}. Garden gate, costs ${1000 + n} euros`);
      const german = Array.from({ length: 200 }, (_, n) => `Er gilt erstmals am ${(n % 28) + 1}. Januar 2027 und jeweils zum 1. des Monats`);
      for (let room = 300; room < 420; room += 7) {
        expect(cutOf(numbered.join("\n"), room), String(room)).toMatch(/costs 1\d{3} euros$/);
        // In one line, too: neither "7." without its point nor "am 2." without its month.
        expect(cutOf(numbered.join(" "), room), String(room)).toMatch(/[a-z,]$/);
        expect(cutOf(german.join(", "), room), String(room)).toMatch(/[a-z,]$/i);
        expect(cutOf(lines.join("\n"), room), String(room)).toMatch(/costs 1\d{3} euros$/);
        expect(cutOf(sentences.join(" "), room), String(room)).toMatch(/costs 1\d{3} euros\.$/);
        const kept = cutOf(spaced.join(" "), room);
        expect(spaced.join(" ").startsWith(`${kept} `), String(room)).toBe(true);
        expect(kept, String(room)).not.toMatch(/for 1$/);
      }
    });
  });

  /**
   * In one of eight talks on a real computer she answered "And points 1 to 5?" from this note, which
   * had only what his question before needed, and made the costs up.
   */
  describe("whose steps were folded into his message", () => {
    const finished = (name: string, args: object, result: string): WireContextMessage[] => {
      const calls = [{ type: "functionCall" as const, name, params: args, result }, "Point 7 costs 840 euros."];
      const items: ChatHistoryItem[] = [{ type: "user", text: "What does point 7 say?" }, { type: "model", response: calls }];
      return [...foldWireSubTrajectories(wire(items, "And points 1 to 5?"), { forceFold: true }).messages].slice(1, 3);
    };
    const read = finished("read_file", { path: `${HOME}/yearly.txt` }, words(4_000));
    const ran = finished("run_command", { command: "make clean" }, words(4_000));

    it("say that only a part of a file is there, and never to run a command again", () => {
      expect(texts(read)[0]).toContain("Only what his question needed was taken from what was read; for anything else in it, read it again.");
      expect(texts(ran)[0]).toContain("Tools: run_command");
      expect(texts(ran)[0]).not.toContain("again");
    });

    it("keep the tool, the file and her answer once what they gave is set aside", () => {
      const [his = "", hers] = texts(shortExchange(read)?.all ?? []);
      expect(his).toMatch(/^What does point 7 say\?/);
      expect(his).toContain("Tools: read_file");
      expect(his).toContain("yearly.txt");
      expect(his).toContain("for anything not said below, read it again]\n</folded_branch>");
      expect(his).not.toContain("a word or two");
      expect(hers).toBe("Point 7 costs 840 euros.");
      const [command = ""] = texts(shortExchange(ran)?.all ?? []);
      expect(command).toContain("[set aside to fit the context window]\n</folded_branch>");
      expect(command).not.toContain("again");
    });

    it("are left as they are where nothing can go", () => {
      expect(shortExchange(wire([{ type: "user", text: "Hello." }, { type: "model", response: ["Hello, Captain."] }]).slice(1, 3))).toBeUndefined();
      expect(shortExchange(read.slice(0, 1))).toBeUndefined();
    });
  });

  it("are named to a model that runs in the app itself, too", () => {
    const tokenizer = Object.assign((text: string): Token[] => Array.from({ length: Math.ceil(text.length / 4) }, (_, i) => i as Token), {
      detokenize: () => "",
      isSpecialToken: () => false,
      isEogToken: () => false,
    }) as unknown as Tokenizer;
    const inApp = (last: string, most: number): ChatHistoryItem[] =>
      fitChatHistory({ chatHistory: [{ type: "system", text: words(1_000) }, ...talk(), { type: "user", text: last }], maxTokensCount: most, tokenizer, chatWrapper: new QwenChatWrapper() });
    const kept = JSON.stringify(inApp(LAST, 2_500));
    for (const name of NAMES) expect(kept, name).toContain(`${name}.txt`);
    expect(kept).toContain("not saved, declined by the user");
    const later = (most: number, answer = "Point 1 costs 540 euros.", hasLooked = true): string => {
      const read: ChatHistoryItem[] = [
        { type: "user", text: "What do points 1 to 5 say?" },
        { type: "model", response: [...(hasLooked ? [{ type: "functionCall" as const, name: "read_file", params: { path: `${HOME}/yearly.txt` }, result: words(9_000) }] : []), answer] },
      ];
      const chatHistory: ChatHistoryItem[] = [{ type: "system", text: words(1_000) }, ...talk(), ...read, { type: "user", text: "And together?" }];
      return JSON.stringify(fitChatHistory({ chatHistory, maxTokensCount: most, tokenizer, chatWrapper: new QwenChatWrapper() }).at(-2));
    };
    expect(later(560)).toContain("yearly.txt");
    expect(later(560)).toContain("read it again");
    expect(later(560)).toContain("Point 1 costs 540 euros.");
    expect(later(900, `Point 1 costs 540 euros. ${words(6_000)}`)).toMatch(/yearly\.txt.*Point 1 costs 540 euros\. a word .*more characters cut to fit the context window/);
    expect(later(900, `Point 1 costs 540 euros. ${words(6_000)}`, false)).toMatch(/Point 1 costs 540 euros\. a word .*more characters cut to fit the context window/);
    const last = words(6_400);
    const tight = JSON.stringify(inApp(last, 2_000));
    expect(tight).toContain(last);
    expect(tight).not.toContain("alpha.txt");
  });
});

import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { awaitsHisWord, isSmallTalk } from "../src/core/smallTalk.ts";
import { brainOnServer, type BrainOnServer } from "./helpers/brainOnServer.ts";

describe("what only chats", () => {
  it.each([
    "hey, how was your day?",
    "How are you today, Navi?",
    "Good morning Astra, how have you been?",
    "I had a really nice day today.",
    "My day was good, thanks for asking!",
    "I’m good, thanks. How are you?",
    "ok that's reassuring, thanks",
    "that's really kind of you",
    "perfect, goodnight",
    "Bye, see you tomorrow",
    "Haha, nice.",
  ])("is small talk: %s", (text) => {
    expect(isSmallTalk(text)).toBe(true);
  });

  it.each([
    // Something is wrong, however short and plainly he says it.
    "I can't go on anymore",
    "I don't see the point anymore",
    "I can't breathe",
    "I swallowed bleach by accident",
    "I took too many tablets",
    "My dad had a stroke",
    "My chest feels tight",
    "I smell gas in the kitchen",
    "We smell smoke",
    "I feel empty inside",
    "my dad died last week",
    "He never calls me back and I'm not coping",
    "I'm not good",
    // He wants something done, or done differently.
    "I finished the draft, send it to Anna",
    "We are out of milk, add it to the list",
    "I'd love a summary of the news",
    "I'd like the lights off",
    "I see, now translate it into French",
    "it's a nice idea, do the same for the other folder",
    "that's great, now the next one",
    "thanks, now make it shorter",
    "I meant the other file",
    "ok, go ahead",
    "summarise the pdf in downloads",
    "read me that article: example.com/heat",
    // He asks, claims, compares, counts or corrects.
    "who won the election in 2024?",
    "how do I calm down before an exam?",
    "is it good?",
    "how was my day?",
    "are you sure? I think it's 1912",
    "I think the moon landing was staged",
    "right, but the earth is flat",
    "I just compared the two proposals and the second one is better",
    "I have 3 apples and give away 2",
    "you're wrong about that",
    // There may be something in it to keep in mind.
    "I had pasta for dinner, it was great",
    "I moved to Berlin last month",
    // Other forms of talk are not known to be small talk.
    "ナヴィ、今日は何をした?",
    "",
    `${"ok ".repeat(50)}thanks`,
  ])("is not: %s", (text) => {
    expect(isSmallTalk(text)).toBe(false);
  });

  it.each([
    ["Shall I delete them all?", true],
    ["The draft is ready. Let me know and I'll send it.", true],
    ["いい天気ですね。散歩に行きますか？", true],
    ["Goodnight, sleep well.", false],
  ])("may be a yes after: %s", (words, waits) => {
    const history: ChatHistoryItem[] = [
      { type: "user", text: "Is this one?" },
      { type: "model", response: [words] },
    ];
    expect(awaitsHisWord(history)).toBe(waits);
    expect(awaitsHisWord([...history, { type: "user", text: "why?" }])).toBe(waits);
  });
});

describe("thinking over what he says", () => {
  let here: BrainOnServer | null = null;
  afterEach(async () => {
    await here?.close();
    here = null;
  });
  const thinks = (): (boolean | undefined)[] =>
    here?.sent.map((body) => body.chat_template_kwargs?.enable_thinking) ?? [];

  it("answers small talk at once, and thinks over the rest, with the same tools on offer", async () => {
    // In the app every turn offers tools for large tasks; one stands for them here.
    const research = {
      description: "Reads up on a question.",
      params: { type: "object", properties: {} },
      handler: () => "",
    };
    here = await brainOnServer({
      deps: { lab: { tools: (tools) => ({ ...tools, research }) as typeof tools } },
    });
    for (const words of [
      "I had such a nice day today",
      "I can't breathe",
      "I'd like the lights off",
      "are you sure? I think it's 1912",
      "we had such nice weather today",
      "ok that's reassuring, thanks",
    ]) {
      await here.say(words);
    }
    // The weather is one of the things she can look up.
    expect(thinks()).toEqual([false, true, true, true, true, false]);
    expect(new Set(here.sent.map((body) => JSON.stringify(body.tools))).size).toBe(1);
    expect(here.sent[0]?.tools?.length).toBeGreaterThan(10);
    // One slot for all of them: a change of mode must not send the conversation elsewhere.
    expect(new Set(here.sent.map((body) => body.id_slot))).toEqual(new Set([0]));
  });

  it("thinks when his word may be the yes she waits for", async () => {
    const research = { description: "Reads up on a question.", params: {}, handler: () => "" };
    here = await brainOnServer({
      deps: { lab: { tools: (tools) => ({ ...tools, research }) as typeof tools } },
      server: { answer: () => ({ message: { content: "Shall I delete all of them?" } }) },
    });
    await here.say("perfect");
    await here.say("perfect");
    expect(thinks()).toEqual([false, true]);
  });

  it("goes on thinking where a change of mode would have the whole conversation read again", async () => {
    here = await brainOnServer({ modelId: "Qwen4-35B-A3B-IQ4_XS" });
    await here.say("I had such a nice day today");
    await here.say("who won the election in 2024?");
    const [small, asked] = here.sent;
    expect(small?.id_slot).toBe(asked?.id_slot);
    expect(small?.chat_template_kwargs).toEqual(asked?.chat_template_kwargs);
  });
});

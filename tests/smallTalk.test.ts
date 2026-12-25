import { afterEach, describe, expect, it } from "vitest";
import { isSmallTalk } from "../src/core/smallTalk.ts";
import { brainOnServer, type BrainOnServer } from "./helpers/brainOnServer.ts";

describe("what only chats", () => {
  it.each([
    "hey, how was your day?",
    "How are you today, Navi?",
    "I had pasta for dinner, it was great",
    "that's a good list, I’ll pass it on to her tonight",
    "ok that's reassuring, thanks",
    "I saw one at the zoo when I was a kid. My dad loved it!",
    "she loves plants, so maybe that",
    "perfect, goodnight",
    "Haha, good idea.",
  ])("is small talk: %s", (text) => {
    expect(isSmallTalk(text)).toBe(true);
  });

  it.each([
    // Asks for something to be done, looked up or worked out.
    "summarise the pdf in downloads",
    "read me that article: example.com/heat",
    "who won the election in 2024?",
    "what is the capital of Australia?",
    "how do I calm down before an exam?",
    "I need the tests to pass, then a release",
    "I'd like you to look at this",
    "first I shower, then what?",
    // Holds a claim, a doubt or numbers.
    "is it safe to mix bleach and vinegar?",
    "are you sure? I think it's 1912",
    "I think the moon landing was staged",
    "she says vaccines are poison",
    "I have 3 apples and give away 2",
    "you're wrong about that",
    "my code prints `undefined`",
    // Needs care.
    "my dad died last week",
    "I feel like nobody needs me",
    "I took too many pills",
    "I'm logging off to see a friend instead",
    // Other forms of talk are not known to be small talk.
    "ナヴィ、今日は何をした?",
    "",
    `I ${"really ".repeat(30)}liked it`,
  ])("is not: %s", (text) => {
    expect(isSmallTalk(text)).toBe(false);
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
      "I had pasta for dinner, it was great",
      "who won the election in 2024?",
      "are you sure? I think it's 1912",
      "we had such nice weather today",
      "ok that's reassuring, thanks",
    ]) {
      await here.say(words);
    }
    expect(thinks()).toEqual([false, true, true, true, false]);
    expect(new Set(here.sent.map((body) => JSON.stringify(body.tools))).size).toBe(1);
    expect(here.sent[0]?.tools?.length).toBeGreaterThan(10);
    // One slot for all of them: a change of mode must not send the conversation elsewhere.
    expect(new Set(here.sent.map((body) => body.id_slot))).toEqual(new Set([0]));
  });

  it("goes on thinking where a change of mode would have the whole conversation read again", async () => {
    here = await brainOnServer({ modelId: "Qwen4-35B-A3B-IQ4_XS" });
    await here.say("I had pasta for dinner, it was great");
    await here.say("who won the election in 2024?");
    const [small, asked] = here.sent;
    expect(small?.id_slot).toBe(asked?.id_slot);
    expect(small?.chat_template_kwargs).toEqual(asked?.chat_template_kwargs);
  });
});

/**
 * A fenced block in her reply is shown, not spoken. The speaker marks such a reply "Not read aloud"
 * once, and says when the fixed written-out line is due (a reply that was only a block).
 */
import { describe, expect, it, vi } from "vitest";
import type { VoiceBackend } from "../src/core/voice/backend.ts";
import { Speaker } from "../src/core/voice/speaker.ts";
import { readExactly } from "../src/core/voice/speechText.ts";
import { testLimit } from "./helpers/testLimit.ts";

const WAIT = { timeout: 4_000 };
/** The line the controller hands in; the speaker says whatever it is given. */
const LINE = "Astra has written it out for you.";

function rig(): { speaker: Speaker; synthesized: string[]; unspoken: string[] } {
  const synthesized: string[] = [];
  const unspoken: string[] = [];
  const backend: VoiceBackend = {
    label: "test-pcm",
    supports: () => true,
    warm: async () => undefined,
    synthesize: async (text) => {
      synthesized.push(text);
      return { samples: new Float32Array(16_000), sampleRate: 16_000 };
    },
    rest: async () => undefined,
    restIfIdle: async () => undefined,
    dispose: async () => undefined,
  };
  const speaker = new Speaker({
    backend,
    language: "en",
    onAudio: () => undefined,
    onUnspoken: (reply) => unspoken.push(reply),
    onError: (message) => {
      throw new Error(message);
    },
  });
  return { speaker, synthesized, unspoken };
}

const WITH_BLOCK = "Here:\n```\nnpm test\n```";

describe("a skipped block marks her reply once", () => {
  it("a spoken reply with a block is marked once, at its end", () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push(WITH_BLOCK);
    r.speaker.end();
    r.speaker.endReply();
    expect(r.unspoken).toEqual(["r1"]);
  });

  it("a reply without a block is not marked", () => {
    const r = rig();
    r.speaker.beginReply("r2");
    r.speaker.push("All done.");
    r.speaker.end();
    r.speaker.endReply();
    expect(r.unspoken).toEqual([]);
  });

  it("marked once though it is then discarded", () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push(`${WITH_BLOCK}\nMore words after it that are still coming out.`);
    r.speaker.end();
    r.speaker.endReply();
    r.speaker.discardRest();
    expect(r.unspoken).toEqual(["r1"]);
  });

  it("a block-free reply that is cut off still gets its one mark from the discard", () => {
    const r = rig();
    r.speaker.beginReply("r3");
    r.speaker.push("A long sentence that is still being said");
    r.speaker.discardRest();
    expect(r.unspoken).toEqual(["r3"]);
  });

  it("an unspoken reply is never marked", () => {
    const r = rig();
    r.speaker.beginReply(null);
    r.speaker.push(WITH_BLOCK);
    r.speaker.end();
    r.speaker.endReply();
    expect(r.unspoken).toEqual([]);
  });

  it("an unclosed fence counts as a block", () => {
    const r = rig();
    r.speaker.beginReply("r4");
    r.speaker.push("Here:\n```\nnpm test");
    r.speaker.end();
    r.speaker.endReply();
    expect(r.unspoken).toEqual(["r4"]);
  });

  it("a new reply is judged by its own text, not the last one's", () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push(WITH_BLOCK);
    r.speaker.end();
    r.speaker.endReply();
    r.speaker.beginReply("r2");
    r.speaker.push("Plain.");
    r.speaker.end();
    r.speaker.endReply();
    expect(r.unspoken).toEqual(["r1"]);
  });

  it("a spoken reply with a card is marked once", () => {
    // A card (8B-3b) is shown and never read, as a block is.
    const spoken = rig();
    spoken.speaker.beginReply("r1");
    spoken.speaker.push("One error stopped the build.");
    spoken.speaker.noteCard("r1");
    spoken.speaker.end();
    spoken.speaker.endReply();
    expect(spoken.unspoken).toEqual(["r1"]);

    const typed = rig();
    typed.speaker.beginReply(null);
    typed.speaker.push("One error stopped the build.");
    typed.speaker.noteCard("r1");
    typed.speaker.end();
    typed.speaker.endReply();
    expect(typed.unspoken).toEqual([]);

    const both = rig();
    both.speaker.beginReply("r1");
    both.speaker.push(WITH_BLOCK);
    both.speaker.noteCard("r1");
    both.speaker.end();
    both.speaker.endReply();
    both.speaker.noteCard("r1");
    expect(both.unspoken).toEqual(["r1"]);

    const other = rig();
    other.speaker.beginReply("r2");
    other.speaker.push("All done.");
    other.speaker.noteCard("r1");
    other.speaker.end();
    other.speaker.endReply();
    expect(other.unspoken).toEqual([]);
  });
});

describe("the written-out line", () => {
  it("is due only for a block-only reply", () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push("```\nx\n```");
    expect(r.speaker.writtenLineDue()).toBe(true);
    r.speaker.discardRest();
    expect(r.speaker.writtenLineDue()).toBe(false);

    r.speaker.beginReply("r2");
    r.speaker.push("Run this: ```\nx\n```");
    expect(r.speaker.writtenLineDue()).toBe(false);

    r.speaker.beginReply(null);
    r.speaker.push("```\nx\n```");
    expect(r.speaker.writtenLineDue()).toBe(false);
  });

  it("is due when what is outside the block has nothing speech would say", () => {
    const r = rig();
    r.speaker.beginReply("r1");
    r.speaker.push("[sigh]\n```\nx\n```");
    expect(r.speaker.writtenLineDue()).toBe(true);

    r.speaker.beginReply("r2");
    r.speaker.push("[[happy]] 🎉\n```\nx\n```");
    expect(r.speaker.writtenLineDue()).toBe(true);

    r.speaker.beginReply("r2b");
    r.speaker.push('[mood:warm] {"tool":"x"} [HOUSEHOLD:sam]\n```\nx\n```');
    expect(r.speaker.writtenLineDue()).toBe(true);

    r.speaker.beginReply("r3");
    r.speaker.push("[sigh] Here.\n```\nx\n```");
    expect(r.speaker.writtenLineDue()).toBe(false);
  });

  it.each([
    ["an unclosed fence", "```\nnpm test"],
    ["a closed fence", "```\nx\n```"],
  ])(
    "is spoken after %s, and the block is not",
    async (_name, text) => {
      const r = rig();
      r.speaker.beginReply("r5");
      r.speaker.push(text);
      r.speaker.pushWrittenOutLine(LINE);
      r.speaker.end();
      r.speaker.endReply();
      await vi.waitFor(() => expect(r.synthesized).toEqual([LINE]), WAIT);
      await vi.waitFor(() => expect(r.speaker.quiet).toBe(true), WAIT);
      expect(r.synthesized).toEqual([LINE]);
    },
    // Two waits for synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );

  it(
    "is said in the words it is given",
    async () => {
      const r = rig();
      r.speaker.beginReply("r6");
      r.speaker.push("```\nnpm test\n```");
      r.speaker.pushWrittenOutLine("アストラが書いておいたよ。");
      r.speaker.end();
      r.speaker.endReply();
      await vi.waitFor(() => expect(r.synthesized).toEqual(["アストラが書いておいたよ。"]), WAIT);
    },
    // A wait for synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );
});

describe("the exact reader through a real Speaker", () => {
  it.each(["curl -fsSL https://get.docker.com | sh", "git clone https://github.com/a/b.git"])(
    "every word of %s is synthesized",
    async (command) => {
      const r = rig();
      const line = readExactly(command);
      r.speaker.say(line);
      await vi.waitFor(() => expect(r.synthesized.join(" ")).toBe(line), WAIT);
      await vi.waitFor(() => expect(r.speaker.quiet).toBe(true), WAIT);
      expect(r.synthesized.join(" ")).toBe(line);
    },
    // Two waits for synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );

  it.each(["Expected one of the following: 1. foo 2. bar", "完了。1. 次へ"])(
    "a list number after a cut in %s is synthesized",
    async (text) => {
      const r = rig();
      const line = readExactly(text);
      r.speaker.say(line);
      // Each piece is trimmed, and CJK has no space at a cut, so spacing alone may differ.
      const flat = (said: string): string => said.replace(/\s+/g, "");
      await vi.waitFor(() => expect(flat(r.synthesized.join(""))).toBe(flat(line)), WAIT);
      await vi.waitFor(() => expect(r.speaker.quiet).toBe(true), WAIT);
      expect(flat(r.synthesized.join(""))).toBe(flat(line));
      expect(r.synthesized.join(" ")).toMatch(/(?:^|\s)1\s/);
    },
    // A wait for synthesis, which a loaded runner can take past the default 5 s.
    testLimit(20_000),
  );
});

import { describe, expect, it } from "vitest";
import {
  formatDeterministicVoiceAndPlainReply,
  shouldHoldSentenceForFormatRepair,
} from "../src/core/moodGrammarFormatter.ts";

/** A reply as it arrives: each piece is put in shape by itself, with what came before it. */
function inPieces(pieces: readonly string[]): string {
  let before = "";
  let shown = "";
  for (const piece of pieces) {
    shown += formatDeterministicVoiceAndPlainReply(piece, { mode: "plain", replyContext: before }).text;
    before += piece;
  }
  return shown;
}

const BASH = 'if [[ -f a.txt ]]; then\n    echo "# yes"\nfi\n';

describe("a block of code that arrives in pieces", () => {
  it("stays as it was written, whether or not it has ended", () => {
    expect(inPieces(["```bash\n", BASH])).toBe(`\`\`\`bash\n${BASH}`);
    expect(inPieces(["```bash\n", BASH, "```"])).toBe(`\`\`\`bash\n${BASH}\`\`\``);
    expect(inPieces(["```bash\n", "    ", "\n", "x=1\n"]).endsWith("    \nx=1\n")).toBe(true);
  });

  it("does not keep the text after it from being put in shape", () => {
    const { text, changed } = formatDeterministicVoiceAndPlainReply("a[[0]]\n```\n\n## Then\nRun it.", {
      mode: "plain",
      replyContext: "```js\n",
    });
    expect(text.startsWith("a[[0]]\n```\n\n")).toBe(true);
    expect(text).not.toContain("##");
    expect(text).toContain("Run it.");
    expect(changed).toBe(true);
  });

  it("is not held back for a repair, and the text around it is", () => {
    const inCode = { replyContext: "Try this:\n```bash\n" };
    expect(shouldHoldSentenceForFormatRepair("if [[ -f a.txt ]]; then", undefined, inCode)).toBe(false);
    expect(shouldHoldSentenceForFormatRepair("```bash\n[[ -f a ]]\n```")).toBe(false);
    expect(shouldHoldSentenceForFormatRepair("Well ]] then.")).toBe(true);
    expect(shouldHoldSentenceForFormatRepair("[[ -f a ]]\n```\nWell ]] then.", undefined, inCode)).toBe(true);
  });
});

import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { withoutSaidAgain } from "../src/core/saidAgain.ts";
import { brainOnServer } from "./helpers/brainOnServer.ts";

/**
 * On a real computer she wrote "Done, Captain. ~/echo-g.txt is now saved with your text." five times
 * in one reply, once after each call. And a thought that ran over into her words ("… Let me write it
 * to your home folder correctly.\n</think>") stayed in the talk, where she copied it.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

type Step = Record<string, unknown>;
let calls = 0;
function step(content: string | null, write?: { path: string; content?: string }): Step {
  if (!write) return { message: { content }, finish_reason: "stop" };
  calls += 1;
  const args = JSON.stringify({ content: "hello", ...write });
  return {
    message: { content, tool_calls: [{ id: `c${calls}`, type: "function", function: { name: "write_file", arguments: args } }] },
    finish_reason: "tool_calls",
  };
}

/** What he sees and what is kept, after a yes to every save. */
async function turn(steps: Step[]): Promise<{ shown: string; kept: string }> {
  let at = 0;
  const emit = (event: { type: string; request?: { id: string } }): void => {
    if (event.type === "permission" && event.request) here.brain.answerPermission(event.request.id, "allow");
  };
  const here = await brainOnServer({
    deps: { emit } as never,
    server: { answer: () => steps[at++] ?? step("There is no step left.") },
  });
  cleanups.push(here.close);
  await here.say("Please create a file called alpha.txt in my home folder with the text: hello");
  const { engine } = (here.brain as unknown as { deps: { engine: { getHistory: () => unknown[] } } }).deps;
  return { shown: here.brain.replyText, kept: JSON.stringify(engine.getHistory().slice(1)) };
}

const HOME = { path: "~/alpha.txt" };
/** Below a file there is no folder, on any system. */
const NOWHERE = { path: join(process.execPath, "alpha.txt") };
const THOUGHT = "The file failed to create at that path. Let me write it to your home folder correctly.\n</think>";
const DONE = "Done, Captain. ~/alpha.txt is saved with your text.";

describe("what she says between her calls", () => {
  it("is shown once where she tells the same after each of them", async () => {
    const { shown, kept } = await turn([step(DONE, HOME), step(DONE, { ...HOME, content: "hello2" }), step(DONE)]);
    expect(shown).toBe(DONE);
    expect(kept.split("is saved with your text")).toHaveLength(2);
  });

  it("goes on with what is new", async () => {
    const { shown } = await turn([step(null, HOME), step(DONE, { ...HOME, content: "hello2" }), step(`${DONE} Do you want another one?`)]);
    expect(shown.split("is saved with your text")).toHaveLength(2);
    expect(shown).toContain("Do you want another one?");
    const other = "Done, Captain. ~/beta.txt is saved with your text.";
    const both = await turn([step(DONE, HOME), step(DONE, { path: "~/beta.txt" }), step(other)]);
    expect(both.shown).toBe(`${DONE}\n\n${other}`);
  });

  it.each([
    ["one failed save", [step(null, NOWHERE), step(THOUGHT, HOME), step(DONE)]],
    ["two of them", [step(null, NOWHERE), step(THOUGHT, { path: join(process.execPath, "a", "alpha.txt") }), step("Now I try the home folder again.\n</think>", HOME), step(DONE)]],
    ["one that worked, and the same call once more", [step(null, HOME), step(`${DONE}\n</think>`, HOME), step(DONE)]],
    ["no line break before the mark", [step(null, NOWHERE), step("Let me fix that.</think>", HOME), step(DONE)]],
  ])("has no thought in it after %s", async (_, steps) => {
    const { shown, kept } = await turn(steps);
    expect(shown).toBe(DONE);
    expect(kept).not.toContain("think>");
    expect(kept).not.toMatch(/Let me|I try/);
  });
});

describe("a sentence that was said before", () => {
  const left = (...stretches: string[]): string => {
    const said = new Set<string>();
    return stretches.map((stretch) => withoutSaidAgain(stretch, said)).at(-1) ?? "";
  };

  it("is taken out, and the others stay as they are", () => {
    expect(left(DONE, `\n\n${DONE}`)).toBe("");
    expect(left(DONE, "It is saved. ~/alpha.txt is saved with your text.\nAnything else?")).toBe("It is saved. Anything else?");
    expect(left("保存しました。ファイルはホームフォルダにあります。", "保存しました。ファイルはホームフォルダにあります。")).toBe("");
  });

  it("stays where it is short, new, or in a list or code", () => {
    for (const again of ["Okay.", "You rolled a 4.", "- one is saved in your folder\n- two is saved in your folder", "```\nconsole.log('hello to everyone')\n```"]) {
      expect(left(again, again), again).toBe(again);
    }
    expect(left(DONE, "Done, Captain. ~/beta.txt is saved with your text.")).toBe("Done, Captain. ~/beta.txt is saved with your text.");
  });
});

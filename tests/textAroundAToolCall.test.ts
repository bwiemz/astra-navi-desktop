import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TOOLS } from "../src/core/permissions.ts";
import { goingOnAfter } from "../src/core/runtimeTruth/replyCut.ts";
import type { ScriptedBrain } from "./helpers/scriptedBrain.ts";
import { expectNoThrownErrors, scriptedBrain } from "./helpers/scriptedBrain.ts";

/** "I'll look it up.The internet is not connected here": what stood between the two was lost. */

let rig: (ScriptedBrain & { dir: string }) | null = null;

afterEach(async () => {
  if (rig) {
    await rig.brain.dispose();
    await rig.config.whenSaved();
    await rm(rig.dir, { recursive: true, force: true });
    rig = null;
  }
  expectNoThrownErrors();
});

/** What he sees of a turn in which she writes each text, with the calculator run between them. */
async function shown(texts: readonly string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-around-tool-"));
  rig = { ...(await scriptedBrain(dir)), dir };
  rig.script.reply = async (prompt) => {
    for (const [at, text] of texts.entries()) {
      if (at > 0) await prompt.functions[TOOLS.calculate]?.handler({ expression: `${at} + 2` });
      prompt.say(text);
    }
  };
  rig.brain.send("How much is 1 + 2?");
  await rig.brain.whenIdle();
  return rig.events.flatMap((event) => (event.type === "text" ? [event.delta] : [])).join("");
}

describe("what she writes before and after a tool runs", () => {
  it.each([
    [["[[neutral]] I'll add it up for you.", "That is three, Captain."]],
    [["I'll add it up for you.", "[neutral] That is three, Captain."]],
    [["", "I'll add it up for you.", "That is three, Captain."]],
    [["I'll add it up for you.\n\n", "\n\nThat is three, Captain.\n\n\n"]],
  ])("stays apart: %j", async (texts) => {
    expect(await shown(texts)).toMatch(/^I'll add it up for you\.\s+That is three, Captain\.$/);
  });

  it("gets the blank back that checking and forming took", () => {
    expect(goingOnAfter("I look.", "\n\nIt is off.", "It is off.", true)).toBe("\n\nIt is off.");
    expect(goingOnAfter("I look.", "It is off.", "It is off.", true)).toBe("\n\nIt is off.");
    expect(goingOnAfter("Hi!", " It is off.", "It is off.", false)).toBe(" It is off.");
    expect(goingOnAfter("はい。", "切れています。", "切れています。", false)).toBe("切れています。");
    for (const [before, said] of [["", "It is off."], ["I look. ", "It is off."], ["I look.", "\nIt is off."], ["I look.", ""]] as const) {
      expect(goingOnAfter(before, `\n\n${said}`, said, true)).toBe(said);
    }
  });
});

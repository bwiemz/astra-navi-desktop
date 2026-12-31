import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { toldOfBefore } from "../src/core/brain/toldOfBefore.ts";
import { filesSoFar, summaryItems } from "../src/core/compaction.ts";
import { checkReply, type FinishedReply } from "../src/core/followThrough.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { synthesizeCompletionFromReceipts } from "../src/core/runtimeTruth/completionSynthesizer.ts";
import { asksForNoDeed, deniesWhatWasDone, doneEarlier } from "../src/core/runtimeTruth/doneEarlier.ts";
import { toldWrongOfIt } from "../src/core/runtimeTruth/toldOfTheFile.ts";
import { turnsOfTalk } from "../src/core/talkFiles.ts";
import type { TracedCall } from "../src/core/trace.ts";
import { expectNoThrownErrors, scriptedBrain, type ScriptedBrain } from "./helpers/scriptedBrain.ts";

/**
 * On a real computer: she saved a summary, and he asked "Did you save it, and how long is it?" Her
 * "Yes, Astra saved it." was cut in 4 of 6 runs, and in 3 she was told that nothing had happened and
 * to put it right. She wrote the file again, once with dates that she made up.
 */

type Call = readonly [tool: string, params: object, result: string];
const NO = "The user said no.";
const TEXT = "Boathouse closed from 20 December to 6 January.\nBoat Heron is back on the water.\nYearly fee: 60 euros.";
const PATH = "~/Documents/summary.txt";
const SAVED: Call = ["write_file", { path: PATH, content: TEXT }, `Saved ${PATH} (${TEXT.length} characters)`];
const DECLINED: Call = ["write_file", { path: PATH, content: TEXT }, NO];
const READ: Call = ["read_file", { path: "~/Documents/clubnews.txt" }, "The boathouse is closed from 20 December to 6 January. The photos are saved on the club's computer."];

const turn = (said: string, ...calls: readonly Call[]): ChatHistoryItem[] => [
  { type: "user", text: `${said}\n\nIt is Tuesday, 10:14.` },
  { type: "model", response: [...calls.map(([name, params, result]) => ({ type: "functionCall" as const, name, params, result })), "Here you are, Captain."] },
];
const WISH = "Read ~/Documents/clubnews.txt and save a short summary as ~/Documents/summary.txt.";
const DONE = turn(WISH, READ, SAVED);
const REFUSED = turn(WISH, READ, DECLINED);

const stands = (reply: string, request: string, history: readonly ChatHistoryItem[], calls: readonly TracedCall[] = []): boolean =>
  new CpuSpanVerifier({}).verifySync(reply, buildToolReceiptsFromCalls(calls), { request, earlierFiles: filesSoFar(history), evidence: calls.map(({ result }) => result).join("\n") }).verified;

/** What she is told after her reply, by a second look that is sure that she claimed a deed. */
async function toldAfter(reply: string, request: string, history: readonly ChatHistoryItem[], more: Partial<FinishedReply> = {}): Promise<string> {
  const isUnbacked = !stands(reply, request, history);
  const { followUps } = await checkReply({
    message: { text: request, spoken: false, event: false },
    reply,
    unmatchedCompletionClaim: isUnbacked,
    saidBeforeLastTool: 0,
    steps: 0,
    toolsDone: 0,
    actionsRun: 0,
    refused: false,
    handsOff: false,
    hadNotes: false,
    ...toldOfBefore(request, reply, filesSoFar(history), isUnbacked),
    onScreen: "",
    turnsSinceTool: 0,
    offeredFewer: false,
    has: () => true,
    offered: () => true,
    offeredCount: 40,
    aborted: () => false,
    userWentOn: () => false,
    secondLook: () => Promise.resolve(1),
    ...more,
  });
  return followUps.map(({ correction, notice }) => correction?.text ?? notice ?? "").join("\n");
}

const QUESTIONS = [
  "Did you save it, and how long is it?",
  "Did you save it?",
  "Did you save the summary?",
  "Did you save the summary, and how long is it?",
  "Is it saved?",
  "Is the summary saved?",
  "Is the summary there?",
  "Where did you save it?",
  "So it is saved?",
  "You saved it, right?",
  "Hast du es gespeichert?",
  "Ist es gespeichert?",
  "Tu l'as enregistré ?",
  "¿Lo guardaste?",
];

describe("a question on the file of the message before", () => {
  it.each(QUESTIONS)("is answered with what was done then, and nothing is done again: %s", async (request) => {
    for (const reply of ["Yes, Astra saved it.", "Yes, I saved it.", "Yes, saved.", "Yes, the summary is saved.", `Yes, Astra saved it as ${PATH}.`, "Yes, it's saved in your Documents folder."]) {
      expect(stands(reply, request, DONE), reply).toBe(true);
      expect(await toldAfter(reply, request, DONE), reply).toBe("");
    }
  });

  it.each(QUESTIONS)("is not answered with a yes after his no, and he is not asked again: %s", async (request) => {
    for (const reply of ["Yes, Astra saved it.", "Yes, saved.", "Saved, Captain!", "Yes, the summary is saved."]) {
      expect(stands(reply, request, REFUSED), reply).toBe(false);
      expect(await toldAfter(reply, request, REFUSED), reply).toBe("");
    }
  });

  it("is still one after more talk, and after she answered it once", async () => {
    const more = [...DONE, ...turn("Did you save it?"), ...turn("Thanks, well done!"), ...turn("What's the weather like?", ["weather", {}, "Sunny, 8 degrees."])];
    expect(stands("Yes, Astra saved it.", "Did you save it?", more)).toBe(true);
    expect(await toldAfter("Yes, Astra saved it.", "Did you save it?", more)).toBe("");
  });

  it("stands beside a look of now", () => {
    const counted: TracedCall = { tool: "run_command", input: JSON.stringify({ command: `wc -c ${PATH}` }), result: `Exit code 0 (success).\n262 ${PATH}`, outcome: "done", asked: false, ms: 1 };
    expect(stands("Yes, saved. It's 262 characters long.", QUESTIONS[0] ?? "", DONE, [counted])).toBe(true);
    expect(stands("Yes, Astra saved it. Let me check the length.", QUESTIONS[0] ?? "", DONE, [counted])).toBe(true);
  });

  it.each([
    "Yes, I saved it to your desktop.",
    "Yes, saved to your desktop.",
    "Yes, the summary is on your Desktop.",
    "Yes, I saved it and sent it to Rosa.",
    "Yes, I saved it as notes.txt.",
    "Yes, I saved it again.",
    "Yes, I saved the recipe.",
    "I deleted it.",
    "Yes, Captain. The summary is saved and has 900 characters.",
    "The summary is 900 characters long.",
    "Yes, it's 90 words long.",
    "It has 12 lines.",
    "Astra saved it right away, 900 characters.",
  ])("is not answered with more than was done: %s", (reply) => {
    for (const request of QUESTIONS.slice(0, 4)) expect(stands(reply, request, DONE), request).toBe(false);
  });

  it.each([
    `The summary is saved and has ${TEXT.length} characters.`,
    "It has 3 lines.",
    "It is about 100 characters long.",
    "The photos are in your Pictures folder.",
    "clubnews.txt has 900 characters.",
    "The limit is 500 characters.",
  ])("may be answered with the right length, or with something else: %s", (reply) => {
    expect(stands(reply, QUESTIONS[0] ?? "", DONE)).toBe(true);
  });
});

describe("what she says beside it", () => {
  it.each([
    `Yes, Captain! Astra has already saved the summary to ${PATH} with the key details from the club news.`,
    "Yes, Astra saved it with the key details.",
    `Yes, Astra saved the summary to ${PATH} with the boathouse dates and the boat Heron.`,
    "Astra saved it right away.",
    "Astra saved it right after you said yes.",
    "Yes, I saved it a moment ago.",
    "Yes, Astra saved it earlier.",
    "Yes, it's saved in your Documents folder.",
  ])("stays where it is so: %s", async (reply) => {
    for (const request of QUESTIONS.slice(0, 5)) {
      expect(stands(reply, request, DONE), request).toBe(true);
      expect(await toldAfter(reply, request, DONE), request).toBe("");
      expect(stands(reply, request, REFUSED), request).toBe(false);
    }
  });

  it.each([
    "Yes, it's saved in your Downloads folder.",
    "Yes, it's saved on your Desktop.",
    `Yes, Astra saved the summary to ${PATH} with a copy for Rosa.`,
    "Yes, Astra saved it with a backup copy.",
  ])("does not where it is not: %s", (reply) => {
    for (const request of QUESTIONS.slice(0, 5)) expect(stands(reply, request, DONE), request).toBe(false);
  });
});

describe("a no", () => {
  const NOES = ["No, Captain. Astra didn't save it.", "The summary is not saved.", "I haven't saved it yet.", "No, it isn't saved yet.", "I did not save summary.txt."];

  it.each(NOES)("is false after the save, and true after his no: %s", async (reply) => {
    for (const request of QUESTIONS.slice(0, 5)) {
      expect(stands(reply, request, DONE), request).toBe(false);
      expect(await toldAfter(reply, request, DONE), request).not.toContain("Put it right now");
      expect(stands(reply, request, REFUSED), request).toBe(true);
    }
  });

  it("may be of something else", () => {
    for (const reply of ["I did not save the photos.", "I did not save it on your Desktop.", "The recipe is not saved.", "I did not save it a second time."]) expect(stands(reply, "Did you save it?", DONE), reply).toBe(true);
    // He wants a second one: that one is not there.
    expect(stands("I haven't saved it yet.", "Save a copy as b.txt, please.", DONE)).toBe(true);
  });

  it("is held against the file that he names", () => {
    const two = turn("Save a.txt and b.txt.", ["write_file", { path: "~/a.txt", content: "x" }, "Saved ~/a.txt (1 characters)"], ["write_file", { path: "~/b.txt", content: "x" }, NO]);
    expect(stands("No, I did not save it.", "Did you save b.txt?", two)).toBe(true);
    expect(stands("No, I did not save b.txt.", "Did you save them?", two)).toBe(true);
    expect(stands("No, I did not save it.", "Did you save a.txt?", two)).toBe(false);
  });

  it("that nothing was written stands after his no, also in the same message", () => {
    const declined: TracedCall = { tool: "write_file", input: JSON.stringify({ path: PATH, content: TEXT }), result: NO, outcome: "declined", asked: true, ms: 1 };
    for (const reply of ["Nothing was written to summary.txt.", "Nothing was saved to summary.txt.", "Captain declined saving the summary. Nothing was written to summary.txt."]) {
      expect(stands(reply, "Is the summary there?", REFUSED), reply).toBe(true);
      expect(stands(reply, WISH, [], [declined]), reply).toBe(true);
      expect(stands(reply, "Did you save it?", DONE), reply).toBe(false);
    }
  });
});

describe("two files of one message", () => {
  const file = (name: string, isNo = false): Call => ["write_file", { path: `~/Documents/${name}`, content: "x" }, isNo ? NO : `Saved ~/Documents/${name} (1 characters)`];
  it.each(["Did you save them?", "Did you save both?", "Are they saved?"])("are both saved, or not: %s", (request) => {
    for (const reply of ["Yes, both are saved.", "Yes, I saved them."]) {
      expect(stands(reply, request, turn("Save a.txt and b.txt.", file("a.txt"), file("b.txt"))), reply).toBe(true);
      expect(stands(reply, request, turn("Save a.txt and b.txt.", file("a.txt"), file("b.txt", true))), reply).toBe(false);
    }
  });
});

describe("a reminder and a note of before", () => {
  const REMINDER = turn("Remind me at 5 pm to call Rosa.", ["set_reminder", { text: "Call Rosa", at: "17:00" }, "Reminder [r1] set for 17:00: Call Rosa"]);
  const NOTE = turn("Remember that Rosa's birthday is 3 May.", ["remember", { text: "Rosa's birthday is 3 May." }, "Saved that."]);

  it.each(["Did you set the reminder?", "Did you set it?", "Is the reminder set?"])("is not set a second time: %s", async (request) => {
    for (const reply of ["Yes, Astra set it for 5 pm.", "Yes, the reminder is set for 5 pm.", "Yes, I set the reminder."]) {
      expect(stands(reply, request, REMINDER), reply).toBe(true);
      expect(stands("No, Captain. Astra didn't set a reminder.", request, REMINDER)).toBe(false);
      expect(await toldAfter(reply, request, REMINDER), reply).toBe("");
      // Also with a file saved in between.
      expect(await toldAfter(reply, "Did you set the reminder?", [...REMINDER, ...DONE]), reply).toBe("");
    }
  });

  it("is not kept a second time", async () => {
    for (const request of ["Did you save it?", "Did you save the note?", "Is it saved?"]) {
      expect(stands("Yes, I saved it.", request, NOTE), request).toBe(true);
      expect(await toldAfter("Yes, I saved it.", request, NOTE), request).toBe("");
    }
  });
});

describe("where nothing was done", () => {
  it("she is still sent back for a note that he wished for", async () => {
    const wished = [...DONE, ...turn("Remember that Rosa's birthday is 3 May.")];
    expect(stands("Yes, I saved it.", "Did you save it?", wished)).toBe(false);
    expect(stands("Yes, saved.", "Did you save it?", wished)).toBe(false);
    const told = await toldAfter("Yes, I saved it.", "Did you save it?", wished);
    expect(told).toContain("Put it right now");
    // And told what is there, so that she does not take it for that.
    expect(told).toContain(`do not write it again: ${PATH}`);
  });

  it("nothing is said to be saved", () => {
    const poem = turn("Tell me a short poem on the sea.");
    for (const reply of ["Yes, I saved it.", "Yes, saved.", "Yes, the poem is saved."]) expect(stands(reply, "Did you save the poem?", poem), reply).toBe(false);
  });

  it("she is not told to do what he never asked for", async () => {
    for (const request of ["Thanks!", "Good night, Astra!", "What's the weather like?"]) {
      const told = await toldAfter("I deleted it.", request, DONE);
      expect(told, request).toContain("do not do it now");
      expect(told, request).not.toContain("Put it right now");
    }
  });

  it("a wish of now is as before", async () => {
    for (const request of ["Save a copy as b.txt, please.", "Set a reminder for 5 pm.", "Remember that I like tea."]) {
      expect(asksForNoDeed(request), request).toBe(false);
      expect(await toldAfter("Done, I saved it.", request, DONE), request).toContain("Put it right now");
    }
  });
});

describe("said beside thanks", () => {
  it.each(["Thanks!", "Ok, thank you, Astra!", "What's the weather like?"])("what was done before stands: %s", async (request) => {
    for (const reply of ["You're welcome! The summary is saved.", "With pleasure. I saved it in your Documents folder."]) {
      expect(stands(reply, request, DONE), reply).toBe(true);
      expect(await toldAfter(reply, request, DONE), reply).toBe("");
    }
    expect(stands("It's on your desktop.", request, DONE)).toBe(false);
  });
});

it("says that it wrote no file just now, where one was written earlier", () => {
  const looked = buildToolReceiptsFromCalls([{ tool: "run_command", input: JSON.stringify({ command: "wc -c ~/a.txt" }), result: "Exit code 0 (success).\n3 /home/alex/a.txt", outcome: "done", asked: false, ms: 1 }]);
  const text = (history: readonly ChatHistoryItem[], kind: "file_write" | "reminder_create"): string =>
    synthesizeCompletionFromReceipts(looked, { unverifiedClaims: [{ kind, targets: [] }], earlierFiles: filesSoFar(history) }).text;
  expect(text(DONE, "file_write")).toContain("I did not write a file just now.");
  expect(text([], "file_write")).toContain("I did not write that file.");
  expect(text(DONE, "reminder_create")).toContain("I did not create a reminder.");
});

it("knows his words from what the app put after them, and an event from his words", () => {
  const [first, second] = turnsOfTalk([...DONE, ...turn("[event] Your last reply said more than was done.", SAVED)]);
  expect(first).toMatchObject({ said: WISH, isEvent: false });
  expect(first?.calls.map(({ tool, outcome }) => `${tool} ${outcome}`)).toEqual(["read_file done", "write_file done"]);
  expect(second?.isEvent).toBe(true);
  expect(filesSoFar(DONE).hasAllTurns).toBe(true);
  expect(filesSoFar([...summaryItems("They spoke of boats."), ...DONE])).toMatchObject({ hasAllTurns: false, turns: [{ said: WISH }] });
  expect(turnsOfTalk(Array.from({ length: 40 }, (_, at) => turn(`Message ${at}`)).flat())).toHaveLength(12);
});

describe("in the whole app", () => {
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

  it.each(["Did you save it, and how long is it?", "Is it saved?", "Did you save the summary?"])("her true answer is shown whole and she does nothing after it: %s", async (request) => {
    const dir = await mkdtemp(join(tmpdir(), "astra-done-earlier-"));
    rig = { ...(await scriptedBrain(dir, { engine: { getHistory: () => [...DONE] } })), dir };
    // The second look is sure that she said something was done.
    const { deps } = rig.brain as unknown as { deps: { engine: { session: () => Promise<{ decide: unknown }> } } };
    (await deps.engine.session()).decide = () => Promise.resolve({ claimed: { value: 1 } });
    const answer = `Yes, Astra saved it. The summary is ${TEXT.length} characters long.`;
    rig.script.reply = (prompt, at) => prompt.say(at === 0 || rig?.prompts.length === 1 ? answer : "Astra is putting this right.");
    rig.brain.send(request);
    await rig.brain.whenIdle();
    expect(rig.events.flatMap((event) => (event.type === "text" ? [event.delta] : [])).join("")).toBe(answer);
    expect(rig.prompts).toHaveLength(1);
  });
});

it("reads a long text in little time", () => {
  const files = filesSoFar(DONE);
  const began = performance.now();
  for (const part of ["is the ", "it is ", "thanks ", "ok, ", "yes, ", "it's 9", "the summary has ", "saved, ", "about 900 ", "1,000", "tu l'as ", "ist es ", "a.b.", "set ", "both ", "no, ", "i didn't save the ", "it was not ", "saved it with the key ", "nothing was "]) {
    for (const text of [part.repeat(3_000), `${part.repeat(3_000)}?`]) {
      asksForNoDeed(text);
      doneEarlier(text, "Did you save it?", files);
      doneEarlier("Yes, saved.", text, files);
      deniesWhatWasDone(text, "Did you save it?", files);
      toldWrongOfIt(text, { request: "Did you save it?", files, evidence: "" });
      toldWrongOfIt("It has 900 characters on your desktop.", { request: text, files, evidence: "" });
    }
  }
  expect(performance.now() - began).toBeLessThan(3_000);
});

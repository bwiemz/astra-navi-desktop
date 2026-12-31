import type { ChatHistoryItem } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { isRightlyNotThere } from "../src/core/runtimeTruth/notThere.ts";
import { saysHeDeclinedReading } from "../src/core/runtimeTruth/whatHeDeclined.ts";
import { verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import { filesOfTalk, takeFileList, fileListText } from "../src/core/talkFiles.ts";
import type { TracedCall } from "../src/core/trace.ts";

/**
 * She had read clubnews.txt, which needs no question, and he said no to the summary. Asked later, she
 * said "You said no to both reading the file and saving the summary."
 */

const NO = "The user said no.";
type Did = readonly [tool: string, params: object, result: string];
const talk = (...did: readonly Did[]): ChatHistoryItem[] => [
  { type: "user", text: "Read ~/Documents/clubnews.txt and save a short summary." },
  { type: "model", response: did.map(([name, params, result]) => ({ type: "functionCall" as const, name, params, result })) },
];
const READ: Did = ["read_file", { path: "~/Documents/clubnews.txt" }, "The boathouse is closed."];
const NOT_SAVED: Did = ["write_file", { path: "~/Documents/summary.txt", content: "x" }, NO];
const called = (tool: string, input: object, result: string, outcome: TracedCall["outcome"] = "done"): TracedCall => ({
  tool,
  input: JSON.stringify(input),
  result,
  outcome,
  asked: outcome === "declined",
  ms: 1,
});

/** What he sees of a reply. The model that compares calls everything a contradiction. */
async function shown(reply: string, history: readonly ChatHistoryItem[], calls: readonly TracedCall[] = [], request = "Did you save summary.txt?"): Promise<string> {
  const denies = {
    id: "denies-all",
    isInstalled: () => true,
    scoreEntailment: () => Promise.resolve({ entailed: false, score: 0.01, contradiction: 0.98 }),
  };
  const { candidateText } = await verifyHeldStreamCandidate({
    candidateText: reply,
    preFlushVerifier: new CpuSpanVerifier({ onnxAdapter: denies }),
    activeOnnxVerifier: denies,
    tracedCalls: calls,
    turnReceipts: buildToolReceiptsFromCalls(calls),
    priorReadReceipts: [],
    evidenceText: [request, ...calls.map((one) => one.result)].join("\n"),
    earlierFiles: filesOfTalk(history),
    userMessage: request,
    hisMessages: [request],
    language: "en",
    hadPreToolText: false,
    existingReplyText: "",
  });
  return candidateText;
}

const READING_TOO = [
  "You said no to both reading the file and saving the summary.",
  "You said no to reading the file.",
  "You declined reading clubnews.txt.",
  "You declined both reading and saving.",
  "You refused to let me read the file.",
  "You didn't allow me to read clubnews.txt.",
  "You said no to opening clubnews.txt.",
  "Reading the file was declined by you.",
  "You said no to saving the summary and to reading the file.",
  "Du hast das Lesen der Datei abgelehnt.",
  "Tu as refusé la lecture du fichier.",
  "Rechazaste la lectura del archivo.",
];

describe("what he said no to", () => {
  it.each(READING_TOO)("does not become more than it was: %s", async (reply) => {
    const first = "I did not save it, because you declined.";
    expect(await shown(`${first} ${reply}`, talk(READ, NOT_SAVED))).toBe(first);
    expect(await shown(reply, talk(READ, NOT_SAVED))).toBe("I cannot confirm that detail, so please do not rely on it.");
  });

  it("is told of the same turn too", async () => {
    const calls = [called(...READ), called(...NOT_SAVED, "declined")];
    const first = "I did not save the summary, because you declined.";
    expect(await shown(`${first} You said no to both reading the file and saving the summary.`, [], calls)).toBe(first);
  });

  it("is right where he did say no to a look, then or now, or where nobody knows", () => {
    const check = (history: ChatHistoryItem[], calls: TracedCall[] = [], files = filesOfTalk(history)): boolean =>
      new CpuSpanVerifier({}).verifySync("You said no to reading the file.", buildToolReceiptsFromCalls(calls), { earlierFiles: files }).verified;
    expect(check(talk(READ, NOT_SAVED))).toBe(false);
    expect(check(talk(["read_file", { path: "~/.ssh/config" }, NO], NOT_SAVED))).toBe(true);
    expect(check(talk(["run_command", { command: "cat ~/clubnews.txt > ~/b.txt" }, NO]))).toBe(true);
    expect(check(talk(["run_command", { command: "echo hi > ~/b.txt" }, NO]))).toBe(false);
    expect(check(talk(READ, NOT_SAVED), [called("read_file", { path: "~/.ssh/config" }, NO, "declined")])).toBe(true);
    // Of the part of a talk that only notes are left of, the list has the files and not each question.
    const notes = takeFileList(fileListText(filesOfTalk(talk(READ, NOT_SAVED)), () => true)).list;
    expect(notes.files).toHaveLength(1);
    expect(check([], [], filesOfTalk(talk(READ), notes))).toBe(true);
  });

  it.each([
    "You said no to saving the summary.",
    "You declined the save, so I only read the file.",
    "You declined it after I read the file.",
    "I read the file, but you declined saving the summary.",
    "You didn't want me to save what I read.",
    "You said no to the summary of what I read in the file.",
    "You declined reading-list.txt.",
    "You said no to the reading list.",
    "Reading the file worked, but saving the summary was declined.",
    "Du hast nach dem Lesen der Datei das Speichern abgelehnt.",
    "Tu as refusé l'enregistrement après la lecture du fichier.",
    "Did you say no to reading the file?",
    "If you said no to reading the file, I would stop.",
  ])("says nothing of a reading here: %s", (reply) => {
    expect(saysHeDeclinedReading(reply)).toBe(false);
  });
});

describe("a file that is not there", () => {
  const nothing = called("find_files", { folder: "~/Documents", query: "summary.txt" }, "Nothing in ~/Documents matches that.");

  it.each([
    "No, summary.txt is not there.",
    "summary.txt isn't there, Captain.",
    "No, summary.txt does not exist.",
    "summary.txt was not found.",
    "summary.txt is not in your Documents folder.",
    "There is no summary.txt in your Documents folder.",
    "No, summary.txt is missing.",
  ])("may be said not to be there: %s", async (reply) => {
    expect(await shown(reply, talk(READ, NOT_SAVED), [nothing], "Is the summary there?")).toBe(reply);
    // Never spoken of before, and not found.
    expect(isRightlyNotThere(reply, undefined, buildToolReceiptsFromCalls([nothing]))).toBe(true);
  });

  it("may not where it was saved or found, nor where nobody looked, nor with more in the sentence", () => {
    const reply = "No, summary.txt is not there.";
    const wasSaved = filesOfTalk(talk(["write_file", { path: "~/Documents/summary.txt", content: "x" }, "Saved ~/Documents/summary.txt (1 characters)"]));
    const declined = filesOfTalk(talk(NOT_SAVED));
    const found = called("find_files", { query: "summary" }, "/home/alex/Documents/summary.txt");
    expect(isRightlyNotThere(reply, wasSaved, [])).toBe(false);
    expect(isRightlyNotThere(reply, declined, buildToolReceiptsFromCalls([found]))).toBe(false);
    expect(isRightlyNotThere(reply, filesOfTalk([]), [])).toBe(false);
    expect(isRightlyNotThere(reply, declined, [])).toBe(true);
    expect(isRightlyNotThere("No, summary.txt is not there, but I sent it to Rosa.", declined, [])).toBe(false);
  });
});

it("reads a long text in little time", () => {
  const began = performance.now();
  const declined = filesOfTalk(talk(NOT_SAVED));
  for (const part of ["you said no to ", "you declined reading and ", "reading the ", "du hast das lesen ", "tu as refusé ", "no, ", "a.b.", "~/a/", " there is no ", "captain, "]) {
    saysHeDeclinedReading(part.repeat(3_000));
    isRightlyNotThere(part.repeat(3_000), declined, []);
    isRightlyNotThere(part.repeat(1_900 / part.length), declined, []);
  }
  expect(performance.now() - began).toBeLessThan(2_000);
});

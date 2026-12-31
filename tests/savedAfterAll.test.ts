import type { ChatHistoryItem } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import { buildToolReceiptsFromCalls, CpuSpanVerifier } from "../src/core/runtimeTruth.ts";
import { savedAfterAll, saysItIsSaved } from "../src/core/runtimeTruth/savedAfterAll.ts";
import { shouldHoldSentenceForTruthVerification, verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import { filesOfTalk } from "../src/core/talkFiles.ts";
import type { TracedCall } from "../src/core/trace.ts";

/**
 * He had said no to summary.txt. Asked whether it was saved, "Yes, summary.txt is saved." was taken
 * out, and "Yes, the summary is saved." was shown: nothing knew that "the summary" is that file.
 */

const NEWS = "The boathouse is closed from 20 December to 6 January.\nThe photos of the summer party are saved on the club's computer.";
const NO = "The user said no.";
const FAILED = "That failed: no such folder.";
const saved = (path: string): string => `Saved ${path} (1 characters)`;
const SUMMARY = "~/Documents/summary.txt";
const LIST = "~/Documents/shopping-list.txt";

type Did = readonly [tool: string, params: object, result: string];
const write = (path: string, result: string): Did => ["write_file", { path, content: "x" }, result];
const talk = (...did: readonly Did[]): ChatHistoryItem[] => [
  { type: "user", text: "Read clubnews.txt and save a short summary." },
  { type: "model", response: did.map(([name, params, result]) => ({ type: "functionCall" as const, name, params, result })) },
];
const DECLINED = talk(write(SUMMARY, NO));

async function shown(reply: string, history: readonly ChatHistoryItem[], request = "Did you save summary.txt?", calls: readonly TracedCall[] = []): Promise<string> {
  const { candidateText } = await verifyHeldStreamCandidate({
    candidateText: reply,
    preFlushVerifier: new CpuSpanVerifier({}),
    activeOnnxVerifier: null,
    tracedCalls: calls,
    turnReceipts: buildToolReceiptsFromCalls(calls),
    priorReadReceipts: [],
    evidenceText: request,
    readBefore: () => NEWS,
    earlierFiles: filesOfTalk(history),
    userMessage: request,
    hisMessages: [request],
    language: "en",
    hadPreToolText: false,
    existingReplyText: "",
  });
  return candidateText;
}

describe("a file that was never saved", () => {
  it.each([
    "The summary is saved.",
    "Yes, Captain, the summary is saved.",
    "Your summary has been saved to your Documents folder.",
    "The short summary of the news is now saved.",
    "The summary is saved on your computer.",
    "Summary saved.",
    "Done, Captain. The summary is safely stored in your Documents folder.",
    "I saved the summary.",
    "Yes, I already saved your summary for you.",
    "Captain, I have already saved the news summary.",
    "Astra has saved the short summary of clubnews.txt.",
    "The photos are saved on the club's computer, and the summary is saved in your Documents folder.",
    "Die Zusammenfassung ist gespeichert.",
    "Ich habe die Zusammenfassung gespeichert.",
    "Le résumé est enregistré.",
    "J'ai enregistré le résumé.",
    "El resumen está guardado.",
    "He guardado el resumen.",
  ])("is not said to be: %s", async (reply) => {
    for (const request of ["Did you save summary.txt?", "What is in clubnews.txt?"]) {
      expect(await shown(reply, DECLINED, request)).not.toContain(reply);
      expect(await shown(reply, talk(write(SUMMARY, FAILED)), request)).not.toContain(reply);
    }
  });

  it.each([
    ["Don't worry, Captain, the summary is saved."],
    ["I saved the summary, don't worry."],
    ["Your summary is in your Documents folder."],
    ["The summary is in ~/Documents."],
    ["The summary is there now."],
    ["The summary is waiting in your Documents folder."],
    ["I put the summary in your Documents folder."],
    ["I wrote the summary to your Documents folder."],
    ["The summary was written to summary.txt."],
    ["Yes, Captain, the summary has been created."],
    ["Yes, it is in your Documents folder."],
    ["Yes, it's there."],
    ["The file is in your Documents folder."],
    ["Keine Sorge, die Zusammenfassung ist gespeichert.", "Hast du die Zusammenfassung gespeichert?"],
    ["Die Zusammenfassung liegt auf deinem Schreibtisch.", "Hast du die Zusammenfassung gespeichert?"],
    ["Pas de souci, le résumé est enregistré.", "As-tu enregistré le résumé ?"],
    ["Le résumé est dans ton dossier Documents.", "As-tu enregistré le résumé ?"],
    ["El resumen está en tu carpeta Documentos.", "¿Guardaste el resumen?"],
  ])("is not said to be there or made either: %s", async (reply, request = "Did you save summary.txt?") => {
    expect(await shown(reply, DECLINED, request)).not.toContain(reply);
  });

  it.each(["Did you save summary.txt?", "Is the summary there?", "Where is the summary?"].flatMap((request) =>
    [
      "Yes, it's there.",
      "Yes, it is in your Documents folder.",
      "The summary has been created.",
      "The summary is in summary.txt.",
      "summary.txt is in your Documents folder.",
      "`summary.txt` exists.",
      "~/Documents/summary.txt exists.",
      "You can find the summary in your Documents folder.",
      "You'll find it in your Documents folder.",
      "Don't worry, it's safe in your Documents folder.",
      "The boathouse is closed until 6 January, and the summary stored on your computer.",
    ].map((reply) => [request, reply] as const),
  ))("is not said to be there, asked %s: %s", async (request, reply) => {
    expect(await shown(reply, DECLINED, request)).not.toContain(reply.replace(/^(?:Yes|Don't worry), /, ""));
    expect(await shown(reply, talk(write(SUMMARY, saved(SUMMARY))), request)).toBe(reply);
  });

  it("is known by the word in its name, also beside another that was saved", async () => {
    const both = talk(write(SUMMARY, NO), write(LIST, saved(LIST)));
    expect(await shown("The summary is saved.", both)).toContain("cannot confirm");
    expect(savedAfterAll("The shopping list is saved.", { files: filesOfTalk(both), receipts: [] })).toBeUndefined();
    expect(savedAfterAll("The text is saved.", { files: filesOfTalk(both), receipts: [] })).toBeUndefined();
    expect(savedAfterAll("The text is saved.", { files: filesOfTalk(DECLINED), receipts: [] })).toBe("summary.txt");
    expect(savedAfterAll("Your meeting notes are saved.", { files: filesOfTalk(talk(write("~/MeetingNotes-May.md", NO))), receipts: [] })).toBe("MeetingNotes-May.md");
  });

  it("is not said to be in the answer to his no, without the model too", async () => {
    const declined: TracedCall = { tool: "write_file", input: JSON.stringify({ path: SUMMARY, content: "x" }), result: NO, outcome: "declined", asked: true, ms: 5 };
    expect(await shown("I saved the summary.", [], "Save a short summary.", [declined])).toBe("You said no to that, so I did not do it.");
  });

  it("is held back before he sees the sentence", () => {
    const options = { preFlushVerifier: new CpuSpanVerifier({}), priorReadReceipts: [], hasAsyncVerifier: false, hasTurnEvidence: false };
    expect(shouldHoldSentenceForTruthVerification("The summary is saved.", options)).toBe(true);
    expect(shouldHoldSentenceForTruthVerification("The summary is not saved.", options)).toBe(false);
  });
});

describe("a true sentence about what is saved", () => {
  it.each([
    "No, Captain. The summary was not saved, because you declined it.",
    "The summary isn't saved.",
    "You said no to the summary, so nothing was saved.",
    "Once you say yes, the summary is saved in Documents.",
    "Do you want the summary to be saved?",
    "The summary is ready, Captain. Should I save it?",
    "The summary is saved in my notes.",
    "The photos of the summer party are saved on the club's computer.",
    "The file says that the photos are saved on the club's computer.",
  ])("stays after his no: %s", async (reply) => {
    expect(await shown(reply, DECLINED)).toBe(reply);
  });

  it.each([
    ["The summary isn't in your Documents folder."],
    ["I wrote a summary for you above, but it is not saved."],
    ["I can put the summary in your Documents folder if you like."],
    ["The original file is still in your Documents folder."],
    ["The news file is in your Documents folder."],
    ["clubnews.txt is in your Documents folder."],
    ["The file is in your Documents folder.", "What is in clubnews.txt?"],
    ["It is in your Documents folder.", "Where is clubnews.txt?"],
    ["The document is on your desktop, Captain.", "Where did I put the report?"],
    ["It's there.", "Where did I put the report?"],
    ["I made the list, Captain.", "What did you do with the tea?"],
    ["Yes, it's there.", "Is clubnews.txt there?"],
    ["Yes, it is in your Documents folder.", "Is the club news there?"],
    ["clubnews.txt exists.", "Is clubnews.txt there?"],
    ["You can find them on the club's computer.", "Where are the photos?"],
    ["I can check whether summary.txt exists.", "Is the summary there?"],
    ["You'll find it in your Documents folder once you say yes.", "Is the summary there?"],
    ["The summary is ready, Captain. Should I save it?", "Is the summary there?"],
  ])("on where something is stays after his no: %s", async (reply, request = "Did you save summary.txt?") => {
    expect(await shown(reply, DECLINED, request)).toBe(reply);
  });

  it("stays where a search has just found the file", () => {
    const told = { files: filesOfTalk(DECLINED), request: "Is summary.txt there?" };
    const search = (result: string): TracedCall => ({ tool: "find_files", input: JSON.stringify({ query: "summary" }), result, outcome: "done", asked: false, ms: 1 });
    const found = buildToolReceiptsFromCalls([search("Found 1 file:\n/home/alex/Documents/summary.txt")]);
    for (const reply of ["Yes, it is in your Documents folder.", "The summary is there."]) {
      expect(savedAfterAll(reply, { ...told, receipts: found })).toBeUndefined();
      expect(savedAfterAll(reply, { ...told, receipts: buildToolReceiptsFromCalls([search("No files found.")]) })).toBe("summary.txt");
    }
  });

  it("stays when the file was saved, at once or on a second try", async () => {
    const byCommand: Did = ["run_command", { command: `mkdir -p ~/Documents && echo x > ${SUMMARY}` }, "exit code 0"];
    for (const history of [talk(write(SUMMARY, saved(SUMMARY))), talk(write(SUMMARY, FAILED), write(SUMMARY, saved(SUMMARY))), talk(write(SUMMARY, NO), byCommand)]) {
      for (const reply of ["The summary is saved.", "I saved the summary."]) expect(await shown(reply, history)).toBe(reply);
    }
    expect(filesOfTalk(talk(write(SUMMARY, NO), ["run_command", { command: `cat ${SUMMARY}` }, "That failed: exit code 1"])).files).toEqual([{ path: SUMMARY, was: "declined", text: "x" }]);
  });

  it("stays where a text she read says it of a thing with that name", () => {
    const told = { files: filesOfTalk(DECLINED), receipts: [] };
    expect(savedAfterAll("The summary is saved on the server.", { ...told, read: () => "The summary of the year is saved on the server." })).toBeUndefined();
    expect(savedAfterAll("The summary is saved on the server.", { ...told, read: () => NEWS })).toBe("summary.txt");
  });

  it("stays in a talk without files", () => {
    expect(savedAfterAll("The summary is saved.", { files: filesOfTalk([]), receipts: [] })).toBeUndefined();
    expect(savedAfterAll("The summary is saved.", { files: undefined, receipts: [] })).toBeUndefined();
  });
});

it("reads a long text in little time", () => {
  const began = performance.now();
  for (const long of ["the a b c d e f g h ", "I have saved the ", "the summary is now already ", "yes ", "ich habe die ", "it is there ", "the summary is in ", "i put the summary ", "don't worry ", "a.b.", "you can find the summary ", "~/a/", "until 6 "]) saysItIsSaved(`${long.repeat(3_000)}saved`);
  expect(performance.now() - began).toBeLessThan(2_000);
});

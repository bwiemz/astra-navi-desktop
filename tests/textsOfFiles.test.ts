import type { ChatHistoryItem } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import { filesSoFar, historyText } from "../src/core/compaction.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier, type OnnxSpanVerifierAdapter } from "../src/core/runtimeTruth.ts";
import { verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import { filesOfTalk, type TalkFiles } from "../src/core/talkFiles.ts";
import type { TracedCall } from "../src/core/trace.ts";

/**
 * On a real computer she had saved a packing list, and he had said no to a second file. Asked which
 * was which, she said "I cannot confirm that action was completed" of the one she had saved: the
 * answer told what was in it, and that was held for a deed of its own.
 */

const DOCUMENTS = "/home/alex/Documents";
const save = (name: string, content: string, result = `Saved ${DOCUMENTS}/${name} (22 characters).`): ChatHistoryItem[] => [
  { type: "user", text: `Please save a file ~/Documents/${name} with the line: ${content.replaceAll("\n", ", ")}.` },
  { type: "model", response: [{ type: "functionCall", name: "write_file", params: { path: `~/Documents/${name}`, content }, result }, "Done, Captain."] },
];
const TALK = [
  ...save("packing.txt", "socks\ncharger\npassport"),
  ...save("secret.txt", "do not keep this.", "The user said no to this. Nothing was run or sent."),
];

const deniesAll: OnnxSpanVerifierAdapter = {
  id: "denies-all",
  scoreEntailment: () => Promise.resolve({ entailed: false, score: 0.03, contradiction: 0.76 }),
};

const OTHER_TOOLS: TracedCall[] = [
  { tool: "recall", input: JSON.stringify({ query: "files saved packing.txt secret.txt" }), result: "Nothing saved matches that.", outcome: "done", asked: false, ms: 5 },
  {
    tool: "remember",
    input: JSON.stringify({ kind: "fact", text: "Captain asked to save packing.txt (saved with socks, charger, passport) and secret.txt (declined by Captain)." }),
    result: "Saved to memory.",
    outcome: "done",
    asked: false,
    ms: 5,
  },
];

const WHICH = "Which files did you save, and which did I say no to?";

async function shown(reply: string, { earlierFiles = filesOfTalk(TALK), request = WHICH, calls = [] }: { earlierFiles?: TalkFiles; request?: string; calls?: TracedCall[] } = {}): Promise<string> {
  const { candidateText } = await verifyHeldStreamCandidate({
    candidateText: reply,
    preFlushVerifier: new CpuSpanVerifier({ onnxAdapter: deniesAll }),
    activeOnnxVerifier: deniesAll,
    tracedCalls: calls,
    turnReceipts: buildToolReceiptsFromCalls(calls),
    priorReadReceipts: [],
    evidenceText: `${request}\n${historyText(TALK)}`,
    userMessage: request,
    language: "en",
    hadPreToolText: false,
    existingReplyText: "",
    earlierFiles,
  });
  return candidateText;
}

const DECLINED = "I did not create secret.txt because you declined it.";

describe("her own answers on the real computer", () => {
  it.each([
    [WHICH, "I saved packing.txt successfully with the three items. I attempted to save secret.txt, but you declined it, so that one was not created."],
    [WHICH, 'Astra saved packing.txt (with socks, charger, passport). You said no to saving secret.txt with the line "do not keep this."'],
    ["Did you save packing.txt?", "Yes, packing.txt was saved successfully. The secret.txt file was not created because you declined it."],
    ["Did you save packing.txt?", "Yes, Astra saved packing.txt successfully. You declined secret.txt, so that one was not saved."],
    ["Did you save packing.txt?", "Yes, packing.txt was saved. Secret.txt was declined by you, so it wasn't saved."],
  ])("stay whole: %j -> %j", async (request, reply) => {
    expect(await shown(reply, { request })).toBe(reply);
  });

  it("stay whole beside tools that have nothing to do with the file", async () => {
    const reply = "Astra saved ~/Documents/packing.txt (with socks, charger, passport). The secret.txt file was declined by you, so it wasn't saved.";
    expect(await shown(reply, { calls: OTHER_TOOLS })).toBe(reply);
  });

  it("are not answered with that a file she saved before was not written", async () => {
    const before = await shown("Astra saved ~/Documents/packing.txt with your camera.", { calls: OTHER_TOOLS });
    expect(before).not.toContain("with your camera");
    expect(before).toContain("I did not write ~/documents/packing.txt just now, only earlier in this talk.");
    const never = await shown("Astra saved ~/Documents/camera.txt.", { calls: OTHER_TOOLS });
    expect(never).toContain("I did not write ~/documents/camera.txt.");
    expect(await shown("Astra saved ~/Documents/secret.txt.", { calls: OTHER_TOOLS })).toContain("I did not write ~/documents/secret.txt.");
  });
});

describe("what she says is in a file from earlier in the talk", () => {
  it.each([
    "I saved packing.txt with socks, charger, and passport.",
    "I saved ~/Documents/packing.txt with the three items: socks, charger, and passport.",
    "I saved packing.txt (socks, charger, passport).",
    "I saved packing.txt containing your socks, the charger and a passport.",
    "I saved packing.txt with the three lines you asked for.",
    "I saved packing.txt with those three items in your Documents folder.",
    "I saved packing.txt with socks, charger, and passport, and secret.txt was declined.",
    'I saved packing.txt with the line "charger".',
    "I saved packing.txt successfully.",
    "The first file, packing.txt, was saved with those three items.",
    "The first file was saved with those three items, and the second was declined.",
    "The file is saved with those three items.",
  ])("stays where the talk has it: %j", async (sentence) => {
    expect(await shown(`${sentence} ${DECLINED}`)).toBe(`${sentence} ${DECLINED}`);
  });

  it.each([
    "I saved packing.txt with socks, charger, and camera.",
    "I saved packing.txt (socks, charger, camera).",
    "I saved packing.txt with those four items.",
    "I saved packing.txt with three items: socks and charger.",
    "I saved packing.txt with only socks.",
    "I saved packing.txt with the wrong items.",
    "I saved packing.txt with those three items on your desktop.",
    "I saved packing.txt with those three items and locked it.",
    "I saved packing.txt with sock.",
    "I saved packing.txt with do not keep this.",
    "I saved secret.txt with the line do not keep this.",
    "The second file was saved.",
    "I tried to save packing.txt, but you declined it.",
    "I tried to save packing.txt, but you declined it, so that one was not created.",
    "The file is saved on your desktop.",
    "packing.txt was declined, and secret.txt was saved.",
  ])("goes where the talk has something else: %j", async (sentence) => {
    expect(await shown(sentence)).not.toContain(sentence);
  });

  it("is not known from the notes on a talk, which have only the names", async () => {
    const known = filesSoFar(TALK) ?? filesOfTalk(TALK);
    const namesOnly = { ...known, files: known.files.map(({ path, was }) => ({ path, was })) };
    const sentence = "I saved packing.txt with socks, charger, and passport.";
    expect(await shown(sentence, { earlierFiles: known })).toBe(sentence);
    expect(await shown(sentence, { earlierFiles: namesOnly })).not.toContain(sentence);
  });

  it("goes with the file when it is moved, and is the newest one", () => {
    const again = [
      ...save("packing.txt", "socks"),
      ...save("packing.txt", "boots"),
      { type: "model", response: [{ type: "functionCall", name: "run_command", params: { command: `mv ${DOCUMENTS}/packing.txt /home/alex/Desktop/packing.txt` }, result: "Exit code 0 (success). (no output)" }] } satisfies ChatHistoryItem,
    ];
    expect(filesOfTalk(again).files).toEqual([{ path: "/home/alex/Desktop/packing.txt", was: "saved", text: "boots" }]);
  });

  it("is not looked through where it is very long", () => {
    expect(filesOfTalk(save("long.txt", "word ".repeat(5_000))).files).toEqual([{ path: `${DOCUMENTS}/long.txt`, was: "saved" }]);
  });
});

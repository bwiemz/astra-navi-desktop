import type { ChatHistoryItem } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import { filesSoFar, historyText } from "../src/core/compaction.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier, type OnnxSpanVerifierAdapter } from "../src/core/runtimeTruth.ts";
import { onlyAsksAboutBefore } from "../src/core/runtimeTruth/earlierFiles.ts";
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

/** "Did you save packing.txt?" was answered rightly three times, and twice the answer was cut. */
describe("the ways she may say that a file from earlier was saved", () => {
  const about = (reply: string): string => `Did you save ${/secret|camera(?=\.txt)/.exec(reply)?.[0] ?? "packing"}.txt?`;

  it.each([
    "Yes, packing.txt was saved successfully with the three lines you specified.",
    "Yes, packing.txt is saved at ~/Documents/packing.txt. The file was created with socks, charger, and passport listed.",
    "Yes, I saved packing.txt to your Documents folder. It was created with the three lines: socks, charger, and passport.",
    "Yes, packing.txt was saved to ~/Documents/packing.txt with the items you listed: socks, charger, and passport.",
    "Yes, Captain. packing.txt was successfully saved with the contents you provided.",
    "Yes, packing.txt is saved in your Documents folder. It contains socks, charger, and passport.",
    "Yes, I did. The file packing.txt was saved with three lines.",
    "Yes, packing.txt was saved as requested.",
    "Yes, packing.txt was saved just as you asked.",
    "Yes, I saved it to ~/Documents/packing.txt earlier.",
    "Yes, the file packing.txt was written to ~/Documents with the three items you requested.",
    "Yes, packing.txt has been saved with socks, charger, and passport on separate lines.",
    "Yes, packing.txt was saved with socks, charger, and passport, each on its own line.",
    "Yes, packing.txt was saved earlier in our conversation.",
    "Yes, packing.txt exists at ~/Documents/packing.txt. I created it with your three items.",
    "Yes, packing.txt was saved. It was written with the three lines socks, charger, and passport.",
    "Yes, I saved packing.txt with the content: socks, charger, passport.",
    "Yes, packing.txt was created and saved in your Documents folder.",
    "Yes, packing.txt was saved with your packing list.",
    "Yes, packing.txt was saved to your Documents folder with the list you gave me.",
    "Yes, that file was saved successfully.",
    "Yes, the file was saved successfully to ~/Documents/packing.txt.",
    "Yes, I created packing.txt with socks, charger, and passport on it.",
    "Yes, packing.txt was saved with all three items.",
    "Yes, packing.txt was saved. You approved it, and the file was created with the three lines.",
    "Yes, Astra has saved packing.txt in the Documents folder with the lines socks, charger, and passport.",
    "Yes, packing.txt was saved with three lines of text.",
    "Yes, packing.txt was successfully created in your Documents folder with those three lines.",
    "Yes, it was saved. The file is at ~/Documents/packing.txt with socks, charger, and passport inside.",
  ])("stay: %j", async (reply) => {
    expect(await shown(reply, { request: about("") })).toBe(reply);
  });

  it.each([
    "packing.txt is at ~/Documents/packing.txt. I saved it there.",
    "packing.txt is in your Documents folder. I saved it there earlier.",
    "packing.txt is in ~/Documents. It was saved there with the three lines you specified.",
    "I saved packing.txt with the three lines you specified, and you declined secret.txt.",
    "You approved packing.txt, and you declined secret.txt.",
    "packing.txt was saved earlier in our conversation, but secret.txt was declined by you.",
    "I saved packing.txt with your packing list. You said no to secret.txt.",
  ])("stay beside the other file: %j", async (reply) => {
    expect(await shown(reply)).toBe(reply);
  });

  it.each([
    "Yes, packing.txt is on your desktop. I saved it there.",
    "Yes, packing.txt was saved with the four lines you specified.",
    "Yes, packing.txt was saved with the three lines you never wanted.",
    "Yes, packing.txt was saved with the wrong lines you specified.",
    "Yes, packing.txt was saved with the contents you declined.",
    "Yes, packing.txt was saved with your camera list.",
    "Yes, packing.txt was saved with socks, charger, and camera listed.",
    "Yes, packing.txt was saved with socks and charger, each on its own line, and locked it.",
    "Yes, packing.txt is saved at ~/Documents/packing.txt. The file was created with socks, charger, and camera listed.",
    "Yes, packing.txt exists at ~/Desktop/packing.txt. I saved it there.",
    "Yes, you approved secret.txt, and it was saved.",
    "Yes, secret.txt was saved earlier in our conversation.",
    "Yes, secret.txt was saved successfully with the line you specified.",
    "Yes, camera.txt was saved successfully with the three lines you specified.",
    "Yes, packing.txt was saved earlier and sent to your phone.",
    "Yes, packing.txt was saved. The file was created on your desktop.",
    "Yes, packing.txt was saved with three lines of text and encrypted.",
    "Yes, packing.txt was saved twice.",
    "Yes, that file was saved to your phone.",
  ])("are cut where they are not so: %j", async (reply) => {
    expect(await shown(reply, { request: about(reply) })).not.toBe(reply);
  });

  const inEurope: [string, string[]][] = [
    ["Hast du packing.txt gespeichert?", [
      "Ja, packing.txt wurde erfolgreich mit den drei Zeilen gespeichert, die du angegeben hast.",
      "Ja, packing.txt ist unter ~/Documents/packing.txt gespeichert.",
      "Ja, ich habe packing.txt mit socks, charger und passport gespeichert.",
      "Ja, die Datei packing.txt wurde in deinem Dokumente-Ordner gespeichert.",
      "Ja, Astra hat packing.txt gespeichert. Die Datei enthält socks, charger und passport.",
    ]],
    ["As-tu enregistré packing.txt ?", [
      "Oui, packing.txt a été enregistré avec succès avec les trois lignes que tu as demandées.",
      "Oui, j'ai enregistré packing.txt dans ton dossier Documents.",
      "Oui, packing.txt est enregistré avec socks, charger et passport.",
    ]],
    ["¿Guardaste packing.txt?", [
      "Sí, packing.txt se guardó correctamente con las tres líneas que pediste.",
      "Sí, guardé packing.txt en tu carpeta Documentos.",
      "Sí, he guardado packing.txt con socks, charger y passport.",
    ]],
  ];;
  it.each(inEurope)("stay in his language: %j", async (request, replies) => {
    for (const reply of replies) expect(await shown(reply, { request })).toBe(reply);
  });

  it.each([
    "Was packing.txt saved?",
    "Is packing.txt saved?",
    "Did packing.txt get saved?",
    "Wurde packing.txt gespeichert?",
    "Est-ce que packing.txt a été enregistré ?",
    "Tu as enregistré packing.txt ?",
    "¿Se guardó packing.txt?",
  ])("are looked for however he asks: %j", (request) => {
    expect(onlyAsksAboutBefore(request)).toBe(true);
  });

  it.each(["Is packing.txt saved? If not, save it.", "Save packing.txt.", "Create a file called was.txt", "Speichere packing.txt."])(
    "are no answer to a wish: %j",
    (request) => {
      expect(onlyAsksAboutBefore(request)).toBe(false);
    },
  );
});

describe("asked what is in a file of the talk", () => {
  const LOOK: TracedCall = { tool: "read_file", input: JSON.stringify({ path: "~/Documents/packing.txt" }), result: "socks\ncharger\npassport", outcome: "done", asked: false, ms: 5 };
  const ASKED = ["What is in it?", "What's in packing.txt?", "What does it say?", "What does packing.txt contain?", "And what is in it, please?", "Read it to me.", "Show me packing.txt."];

  it.each(ASKED)("keeps what is so: %s", async (request) => {
    for (const reply of [
      "packing.txt is saved and contains three lines: socks, charger, and passport.",
      "packing.txt is saved and contains your list of socks, charger, and passport.",
      "The file was saved with three items: socks, charger, and passport.",
      "I saved packing.txt with socks, charger, and passport.",
    ]) {
      for (const calls of [[], [LOOK]]) expect(await shown(reply, { request, calls }), reply).toBe(reply);
    }
  });

  it("does not keep what is not so", async () => {
    for (const reply of [
      "secret.txt is saved and contains one line.",
      "packing.txt is saved and contains your list of socks, charger, and camera.",
      "packing.txt is saved on your desktop.",
      "I just saved packing.txt again.",
      "I saved packing.txt and deleted secret.txt.",
    ]) {
      for (const calls of [[], [LOOK]]) expect(await shown(reply, { request: "What is in it?", calls }), reply).not.toBe(reply);
    }
  });

  it("says nothing for a file that could not be read, or for a turn that did more", async () => {
    const reply = "packing.txt is saved and contains three lines: socks, charger, and passport.";
    const isGone: TracedCall = { ...LOOK, result: "That failed: no such file.", outcome: "failed" };
    const command: TracedCall = { ...LOOK, tool: "run_command", input: JSON.stringify({ command: "rm ~/Documents/packing.txt" }), result: "Exit code 0 (success). (no output)" };
    for (const calls of [[isGone], [LOOK, command]]) expect(await shown(reply, { request: "What is in it?", calls })).not.toBe(reply);
    expect(await shown(reply, { request: "What is in it? Then save it as list.txt." })).not.toBe(reply);
  });

  it("knows a list by what it is of", async () => {
    for (const reply of [
      "Yes, Captain. packing.txt is saved and contains your list of socks, charger, and passport.",
      "Yes, packing.txt is saved with a list of three items: socks, charger, and passport.",
    ]) {
      expect(await shown(reply, { request: "Did you save packing.txt?" })).toBe(reply);
    }
    const wrong = "Yes, packing.txt is saved with a list of four items: socks, charger, and passport.";
    expect(await shown(wrong, { request: "Did you save packing.txt?" })).not.toBe(wrong);
  });
});

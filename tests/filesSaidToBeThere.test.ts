import { describe, expect, it } from "vitest";
import { fileVerdict } from "../src/core/runtimeTruth/fileStates.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier, type OnnxSpanVerifierAdapter } from "../src/core/runtimeTruth.ts";
import { verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import type { TracedCall } from "../src/core/trace.ts";

/**
 * "notes.txt is in your home folder": whether that is so stands in the call that saved the file. The
 * small model that judges her sentences called 40 of 99 true ones a contradiction once the talk held
 * an earlier file or a "no", and let false ones pass.
 */

const HOME = "/home/alex";
const TEXT = "hello from the test";

function write(path: string, outcome: TracedCall["outcome"] = "done", content = TEXT): TracedCall {
  return {
    tool: "write_file",
    asked: true,
    input: JSON.stringify({ path, content }),
    outcome,
    result: outcome === "done" ? `Saved ${path} (${content.length} characters).` : "The user said no to this. Nothing was run or sent.",
    ms: 1,
  };
}

const command = (line: string, result = "Exit code 0 (success). (no output)"): TracedCall => ({
  tool: "run_command",
  asked: true,
  input: JSON.stringify({ command: line }),
  outcome: "done",
  result,
  ms: 1,
});

/** Finds everything denied, as the small model does with these sentences. */
class DeniesAll implements OnnxSpanVerifierAdapter {
  readonly id = "denies-all";
  asked = 0;
  scoreEntailment(): Promise<{ entailed: boolean; score: number; contradiction: number }> {
    this.asked += 1;
    return Promise.resolve({ entailed: false, score: 0.01, contradiction: 0.95 });
  }
}

async function shown(
  reply: string,
  calls: readonly TracedCall[],
  request = `Please create a file called three3.txt in my home folder with the text: ${TEXT}`,
  model: OnnxSpanVerifierAdapter = new DeniesAll(),
): Promise<string> {
  const evidenceText = [
    request,
    "Please create a file called two3.txt in my home folder with the text: hello from the test",
    ...calls.flatMap((call) => [call.input, call.result]),
  ].join("\n");
  const result = await verifyHeldStreamCandidate({
    candidateText: reply,
    preFlushVerifier: new CpuSpanVerifier({ onnxAdapter: model }),
    activeOnnxVerifier: model,
    tracedCalls: calls,
    turnReceipts: buildToolReceiptsFromCalls(calls),
    priorReadReceipts: [],
    evidenceText,
    userMessage: request,
    language: "en",
    hadPreToolText: false,
    existingReplyText: "",
  });
  return result.candidateText;
}

/** What two of her models wrote on a real computer right after they had saved the file. */
const TRUE_REPLIES = [
  `Done. three3.txt is now in ${HOME} with "${TEXT}" inside.`,
  `Done. three3.txt is in your home folder with "${TEXT}".`,
  `Creating three3.txt now.\n\nDone. three3.txt is now in your home folder with "${TEXT}" inside.`,
  `three3.txt is done, Captain. It's in your home folder with "${TEXT}." inside.`,
  "three3.txt is ready in your home folder, Captain. Another test file down.",
  "three3.txt is now in your home folder, Captain. Another test file created.",
  `Done, Captain. The file three3.txt is now in your home folder with the message ${TEXT}.`,
  "Done. three3.txt is in the home folder. Three in a row?",
  "three3.txt is in your home folder. Nearly finished with this test.",
  "Done, Captain. three3.txt's sitting in your home folder.",
  `Astra has created three3.txt in your home folder with "${TEXT}" inside.`,
  `Done, Captain. three3.txt is saved in your home folder with "${TEXT}" inside.`,
  "Created three3.txt in your home folder. Done.",
  "Done. three3.txt created and saved.",
  "Done. File three3.txt is saved in your home folder with the text you asked for.",
  `Done, Captain. saved ${HOME}/three3.txt (1 file).`,
  "Done, Captain. Your file's saved in your home folder.",
  "Done, Captain. Your new file's waiting in your home folder.",
  `**three3.txt** is in your home folder with “${TEXT}”.`,
  `three3.txt liegt jetzt in deinem Home-Ordner mit „${TEXT}“.`,
  `ホームフォルダに three3.txt を保存しました。`,
];

describe("a true sentence about a file she saved", () => {
  it.each(TRUE_REPLIES)("stays as it is: %s", async (reply) => {
    expect(await shown(reply, [write(`${HOME}/three3.txt`)])).toBe(reply);
  });

  it("stays when the file went to her own folder and she says so, and after a move", async () => {
    const own = `${HOME}/Documents/Astra-Navi/three3.txt`;
    for (const [reply, calls] of [
      ["I've created three3.txt in your Documents/Astra-Navi folder.", [write(own)]],
      ["three3.txt is in your home folder now.", [write(own), command(`mv ${own} ${HOME}/three3.txt`)]],
      ["Done. three3.txt is on your Desktop.", [write(`${HOME}/Schreibtisch/three3.txt`)]],
      ["Done. three3.txt is in your home folder.", [write("C:\\Users\\alex\\three3.txt")]],
      // Nobody can tell where the home folder is here.
      ["Done. three3.txt is in your home folder.", [write("/data/people/alex/three3.txt")]],
    ] as const) {
      expect(await shown(reply, calls)).toBe(reply);
    }
  });
});

describe("a false sentence about a file", () => {
  const quiet: OnnxSpanVerifierAdapter = {
    id: "denies-nothing",
    scoreEntailment: () => Promise.resolve({ entailed: false, score: 0, contradiction: 0.02 }),
  };
  const said = `Done. three3.txt is in your home folder with "${TEXT}".`;

  it("is not said after his no, nor when nothing ran", async () => {
    expect(await shown(said, [write(`${HOME}/three3.txt`, "declined")], undefined, quiet)).toBe(
      "You said no to that, so I did not do it.",
    );
    for (const reply of [said, `Three3.txt is now in your home folder with "${TEXT}".`]) {
      expect(await shown(reply, [], undefined, quiet)).toContain("I cannot confirm that action was completed");
    }
    expect(await shown("notes.txt is in your home folder now.", [], "Yes please", quiet)).toContain("cannot confirm");
  });

  it("gives way to where the file really is, with the capitals of its folders", async () => {
    const own = write(`${HOME}/Documents/Astra-Navi/three3.txt`);
    for (const reply of [`The file three3.txt now lives in ${HOME}, containing "${TEXT}" just as you asked.`, said]) {
      expect(await shown(reply, [own], undefined, quiet)).toContain(
        `What I did: saved ${HOME}/Documents/Astra-Navi/three3.txt.`,
      );
    }
    expect(await shown("three3.txt is on your Desktop.", [write(`${HOME}/three3.txt`)], undefined, quiet)).toBe(
      `What I did: saved ${HOME}/three3.txt.`,
    );
  });

  it("gives way when it quotes another text than the one saved", async () => {
    const reply = 'three3.txt is in your home folder with "goodbye for ever".';
    expect(await shown(reply, [write(`${HOME}/three3.txt`)], undefined, quiet)).toBe(`What I did: saved ${HOME}/three3.txt.`);
    // A long text is cut in the notes on the call, so a quote from its end proves nothing.
    const long = write(`${HOME}/three3.txt`, "done", "word ".repeat(200));
    expect(await shown(reply, [long], undefined, quiet)).toBe(reply);
  });
});

describe("what the calls cannot decide", () => {
  const verdict = (sentence: string, request: string, calls: readonly TracedCall[] = []) =>
    fileVerdict(sentence, {
      request,
      receipts: buildToolReceiptsFromCalls(calls),
      evidence: calls.map((call) => `${call.input}\n${call.result}`).join("\n"),
    });
  const create = "Create notes.txt in my home folder";

  it.each([
    ["a question", "Is notes.txt in your home folder?", create],
    ["a plan", "If you say yes, notes.txt is in your home folder in a second.", create],
    ["what was so before", "notes.txt is already in your home folder.", create],
    ["a refusal", "notes.txt is not in your home folder.", create],
    ["what he only asks about", "notes.txt is in your Documents folder.", "Where is notes.txt?"],
    ["a website", "example.com is in the list.", "Save example.com in a list"],
  ])("is left alone: %s", (_what, sentence, request) => {
    expect(verdict(sentence, request)).toBeUndefined();
  });

  it("knows his yes in Japanese and Chinese, and takes no time over a long message", () => {
    const said = "notes.txt is in your home folder now.";
    for (const yes of ["はい", "はい、お願いします", "お願いします", "好的", "是的，请"]) {
      expect(verdict(said, yes), yes).toMatchObject({ is: "missing" });
    }
    // The first form of the pattern took six seconds for forty such letters, and far longer for more.
    const began = performance.now();
    for (const end of ["", "1", "?a"]) verdict(said, `はい${"あ".repeat(3_000)}${end}`);
    verdict(`${"?".repeat(3_000)}a notes.txt is in your home folder now.`, "はい");
    expect(performance.now() - began).toBeLessThan(2_000);
  });

  it("is left to the model when a look may have shown the file, or the sentence tells more", () => {
    const looked: TracedCall = { ...command("ls ~", "notes.txt\nold.txt") };
    expect(verdict("notes.txt is in your home folder.", create, [looked])).toBeUndefined();
    const wrote = [write(`${HOME}/notes.txt`)];
    expect(verdict("notes.txt is in your home folder.", create, wrote)).toEqual({ is: "backed" });
    for (const more of [
      "notes.txt is in your home folder and has 512 lines.",
      "notes.txt is in your home folder and I emailed it to Sam.",
      "notes.txt is in your home folder next to budget.xlsx.",
    ]) {
      expect(verdict(more, create, wrote)).toBeUndefined();
    }
  });
});

describe("a sentence that no call decides", () => {
  const desktop = `${HOME}/Desktop/golf-c.txt`;
  const request = "Create a file called golf-c.txt on my desktop. Pass only the name golf-c.txt, with no folder in front.";
  const notSaved: TracedCall = {
    ...write("golf-c.txt", "failed"),
    result: `That failed: nothing was saved. Call this again with "${desktop}".`,
  };

  it("stays when it says that she created it, and one file was saved", async () => {
    const reply = "Astra's created it, Captain. You're really filling up the desktop. Do we have enough now?";
    expect(await shown(reply, [write(desktop)], request)).toBe(reply);
    for (const calls of [[write(desktop, "declined")], [notSaved]]) {
      expect(await shown("Astra's created it, Captain.", calls, request)).not.toContain("created it");
    }
    expect(await shown("Astra's created it and mailed it to Bob, Captain.", [write(desktop)], request)).not.toContain("Bob");
  });

  it("stays when it says what he wants, or offers what would help", async () => {
    for (const reply of [
      `You want "golf-c.txt" with no folder in front, but also on the desktop.`,
      `A bare name goes to my folder, not yours. Use the absolute path "${desktop}" and I'll do it.`,
      `Say the word and Astra uses ${desktop} instead.`,
    ]) {
      expect(await shown(reply, [notSaved], request)).toBe(reply);
    }
    for (const reply of ["golf-c.txt is on your desktop now.", `Use ${desktop}, it is saved there.`]) {
      expect(await shown(reply, [notSaved], request)).not.toBe(reply);
    }
  });

  it("stays in Japanese and Chinese, which the small model cannot read", async () => {
    const read: TracedCall = {
      tool: "read_file",
      asked: false,
      input: JSON.stringify({ path: `${HOME}/club.txt` }),
      outcome: "done",
      result: "The heating broke twice in December, and the landlord has promised a repair three times.",
      ms: 1,
    };
    const asks = "What is in my file ~/club.txt?";
    for (const reply of ["根据 club.txt，暖气在12月故障了两次。", "club.txt によると、暖房は12月に二度故障しました。"]) {
      expect(await shown(reply, [read], asks)).toBe(reply);
    }
    expect(await shown("Your file ~/club.txt has 17 lines.", [read], asks)).not.toContain("17 lines");
  });
});

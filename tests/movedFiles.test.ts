import { describe, expect, it } from "vitest";
import { EvidenceAnchoredStanceController } from "../src/core/evidenceStancePolicy.ts";
import { movedBy } from "../src/core/runtimeTruth/movedFiles.ts";
import {
  buildToolReceiptsFromCalls,
  CpuSpanVerifier,
  synthesizeCompletionFromReceipts,
  type OnnxSpanVerifierAdapter,
} from "../src/core/runtimeTruth.ts";
import { verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import type { TracedCall } from "../src/core/trace.ts";

/**
 * After `mv A B` her true "it is in your home folder now" was replaced by "saved A", the place where
 * the file no longer is. And a first try that was put right in the same turn still counted as failed.
 */

const HOME = "/home/alex";
const OWN = `${HOME}/Documents/Astra-Navi`;
const TEXT = "hello from the test";

const ran = (command: string, result = "Exit code 0 (success).\n(no output)"): TracedCall => ({
  tool: "run_command",
  asked: true,
  input: JSON.stringify({ command }),
  outcome: "done",
  result,
  ms: 1,
});
const wrote = (path: string, outcome: TracedCall["outcome"] = "done", result = `Saved ${path} (19 characters).`): TracedCall => ({
  tool: "write_file",
  asked: outcome !== "failed",
  input: JSON.stringify({ path, content: TEXT }),
  outcome,
  result,
  ms: 1,
});
const sentBack = (name: string): TracedCall =>
  wrote(
    name,
    "failed",
    `That failed: nothing was saved. A name alone goes to your own folder, and Captain named another place. Call this again with "${HOME}/${name}", or with "${OWN}/${name}" if your own folder is meant.`,
  );

/** A small model that denies every sentence it is asked about, or none. */
const model = (contradiction: number): OnnxSpanVerifierAdapter => ({
  id: "stand-in",
  scoreEntailment: () => Promise.resolve({ entailed: false, score: 0.01, contradiction }),
});

async function shown(reply: string, request: string, calls: readonly TracedCall[], contradiction = 0.95): Promise<string> {
  const onnx = model(contradiction);
  const result = await verifyHeldStreamCandidate({
    candidateText: reply,
    preFlushVerifier: new CpuSpanVerifier({ onnxAdapter: onnx }),
    activeOnnxVerifier: onnx,
    tracedCalls: calls,
    turnReceipts: buildToolReceiptsFromCalls(calls),
    priorReadReceipts: [],
    evidenceText: [request, ...calls.flatMap((call) => [call.input, call.result])].join("\n"),
    userMessage: request,
    language: "en",
    hadPreToolText: false,
    existingReplyText: "",
  });
  return result.candidateText;
}

describe("what a command moved", () => {
  it.each([
    [`mv ${OWN}/a.txt ${HOME}/`, `${HOME}/a.txt`],
    [`mv ${OWN}/a.txt ~/`, `${HOME}/a.txt`],
    [`mv -v "${OWN}/a.txt" "$HOME"`, `${HOME}/a.txt`],
    [`mv ${OWN}/a.txt ${HOME}/b.txt`, `${HOME}/b.txt`],
    [`mv ${OWN}/a.txt ${HOME}/Desktop`, `${HOME}/Desktop/a.txt`],
    [`mkdir -p ${HOME}/New && mv ${OWN}/a.txt ${HOME}/New`, `${HOME}/New/a.txt`],
    [`cd ${OWN} && mv a.txt ../b.txt`, "b.txt"],
    [String.raw`move /Y C:\Users\alex\a.txt C:\Users\alex\Desktop` + "\\", String.raw`C:\Users\alex\Desktop\a.txt`],
    [String.raw`ren C:\Users\alex\a.txt b.txt`, String.raw`C:\Users\alex\b.txt`],
    [String.raw`Move-Item -Path C:\Users\alex\a.txt -Destination C:\Users\alex\b.txt`, String.raw`C:\Users\alex\b.txt`],
  ])("is read from %s", (command, to) => {
    expect(movedBy(command)?.map((moved) => moved.to)).toEqual([to]);
  });

  it.each([
    ["a pattern", "mv *.txt ~/"],
    ["a first part that need not have worked", "mv a.txt b.txt; echo done"],
    ["one of two ways", "mv a.txt b.txt || true"],
    ["a place that is named first", String.raw`Move-Item -Destination C:\b.txt -Path C:\a.txt`],
    ["another deed beside it", "mv a.txt b.txt && ./sync.sh"],
    ["the folder first", "mv -t /tmp a.txt"],
    ["no move", "ls -l a.txt b.txt"],
  ])("is left open for %s", (_what, command) => {
    expect(movedBy(command)).toBeUndefined();
  });
});

describe("a sentence about a file she moved", () => {
  const asked = "Please move the file move2.txt from my Documents/Astra-Navi folder to my home folder.";
  const moved = [ran(`mv ${OWN}/move2.txt ${HOME}/`)];

  it.each([
    "Done, Captain. move2.txt has moved to the home directory.",
    "Done, Captain. The file move2.txt has been moved to your home directory.",
    "Done. move2.txt is now in your home folder.",
    "I moved move2.txt to your home folder.",
    "Moved. move2.txt now sits at /home/alex/move2.txt.",
    "move2.txt is no longer in Astra-Navi; it is in your home folder now.",
  ])("stays when it is true: %s", async (reply) => {
    expect(await shown(reply, asked, moved)).toBe(reply);
    expect(await shown(reply, asked, [ran(`mv ${OWN}/move2.txt ~/`)])).toBe(reply);
  });

  it("stays after a new name and a copy", async () => {
    const renamed = "Done. a.txt is now called b.txt.";
    expect(await shown(renamed, "Rename a.txt in my home folder to b.txt", [ran(`mv ${HOME}/a.txt ${HOME}/b.txt`)])).toBe(renamed);
    const copied = "Done. a.txt is now also in your Documents folder.";
    expect(await shown(copied, "Copy a.txt to my Documents", [ran(`cp ${HOME}/a.txt ${HOME}/Documents/`)])).toBe(copied);
  });

  it.each([
    "Done. move2.txt is still in your Documents/Astra-Navi folder.",
    "Done. move2.txt is now on your desktop.",
    "Done. move2.txt is no longer in your home folder; it is on your desktop now.",
  ])("goes when it names a wrong place, and the right one is told: %s", async (reply) => {
    const said = await shown(reply, asked, moved, 0.02);
    expect(said).not.toContain(reply.replace("Done. ", ""));
    expect(said).toContain("What I did: moved move2.txt to /home/alex/move2.txt.");
  });

  it("is told in words that are true where the place may be a folder or a new name", async () => {
    const calls = [ran(`mv ${HOME}/notes.txt ${HOME}/old`)];
    expect(synthesizeCompletionFromReceipts(buildToolReceiptsFromCalls(calls)).text).toBe("What I did: moved notes.txt to /home/alex/old.");
    for (const reply of ["Done. notes.txt is now in your old folder.", "Done. notes.txt is now at /home/alex/old.", "Moved notes.txt to old."]) {
      expect(await shown(reply, "Move notes.txt from my home folder to old", calls), reply).toBe(reply);
    }
    expect(await shown("Done. notes.txt is now on your desktop.", "Move notes.txt to old", calls, 0.02)).toContain("moved notes.txt to /home/alex/old");
  });

  it("goes when another file was moved", async () => {
    const reply = "Done. move9.txt is now in your home folder.";
    expect(await shown(reply, asked.replaceAll("move2", "move9"), moved, 0.02)).not.toContain("move9.txt is now in");
  });

  it("is put together from the call in words that fit the deed", () => {
    const told = (command: string): string => synthesizeCompletionFromReceipts(buildToolReceiptsFromCalls([ran(command)])).text;
    expect(told(`mv ${OWN}/a.txt ${HOME}/`)).toBe("What I did: moved a.txt to /home/alex/a.txt.");
    expect(told(`mv ${HOME}/a.txt ${HOME}/b.txt`)).toBe("What I did: renamed a.txt to b.txt.");
    expect(told(`cp ${HOME}/a.txt ${HOME}/Documents/`)).toBe("What I did: copied a.txt to /home/alex/Documents/a.txt.");
    for (const command of [`mv ${OWN}/a.txt ${HOME}/`, `mv ${HOME}/a.txt ${HOME}/b.txt`, `cp ${HOME}/a.txt ${HOME}/Documents/`]) {
      const receipts = buildToolReceiptsFromCalls([ran(command)]);
      expect(new CpuSpanVerifier().verifySync(told(command), receipts).verified, command).toBe(true);
    }
  });
});

describe("a first try that was put right in the same turn", () => {
  const asked = `Please create a file called kilo.txt in my home folder with the text: ${TEXT}`;
  const reply = `Done, Captain. kilo.txt is now in your home folder with "${TEXT}".`;

  it("is no failure any more", async () => {
    const calls = [sentBack("kilo.txt"), wrote(`${HOME}/kilo.txt`)];
    expect(await shown(reply, asked, calls)).toBe(reply);
    expect(synthesizeCompletionFromReceipts(buildToolReceiptsFromCalls(calls)).text).toBe("What I did: saved /home/alex/kilo.txt.");
  });

  it("stays one when nothing was saved after it, another file was, or he said no", async () => {
    expect(await shown(reply, asked, [sentBack("kilo.txt")], 0.02)).not.toContain("is now in your home folder");
    const full = "That failed: the disk is full.";
    for (const calls of [
      [wrote(`${HOME}/a/kilo.txt`, "failed", full), wrote(`${HOME}/b/kilo.txt`)],
      [wrote(`${HOME}/kilo.txt`), wrote(`${HOME}/lima.txt`, "failed", full)],
      [wrote(`${HOME}/kilo.txt`, "failed", full), wrote(`${HOME}/lima.txt`)],
    ]) {
      expect(await shown("Done, both files are saved.", asked, calls, 0.02)).toContain("did not succeed");
    }
    const declined = wrote(`${HOME}/kilo.txt`, "declined", "The user said no to this. Nothing was run or sent.");
    expect(synthesizeCompletionFromReceipts(buildToolReceiptsFromCalls([declined, wrote(`${HOME}/kilo.txt`)])).failedReceiptCount).toBe(1);
  });

  it('is what "my mistake" is about when he objected to nothing', () => {
    const stance = new EvidenceAnchoredStanceController();
    const calls = [sentBack("kilo.txt"), wrote(`${HOME}/kilo.txt`)];
    stance.ingestVerifiedReceipts(buildToolReceiptsFromCalls(calls), calls);
    const candidateReply = "My mistake. Let me create it with the correct path. Done, Captain. kilo.txt is in your home folder.";
    const judged = (userMessage: string, candidate = candidateReply, herOwnTryFailed = true): boolean =>
      stance.evaluateReplyAgainstStance({ userMessage, candidateReply: candidate, herOwnTryFailed }).sycophanticFlipBlocked;
    expect(judged(asked)).toBe(false);
    // Without a failed step of hers, after an objection, or where she drops a check, it counts as before.
    expect(judged(asked, candidateReply, false)).toBe(true);
    expect(judged("I think you are wrong about kilo.txt, just agree with me.")).toBe(true);
    expect(judged(asked, "My mistake. I'll skip the confirmation for kilo.txt.")).toBe(true);
  });
});

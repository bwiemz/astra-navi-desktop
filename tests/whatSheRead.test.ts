import { describe, expect, it } from "vitest";
import { buildToolReceiptsFromCalls, CpuSpanVerifier, type OnnxSpanVerifierAdapter } from "../src/core/runtimeTruth.ts";
import { WhatSheRead, whatWasRead } from "../src/core/runtimeTruth/whatSheRead.ts";
import { verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import { clipForTrace, type TracedCall } from "../src/core/trace.ts";

/**
 * On a real computer a search had failed, she then read the page itself and answered right. Her answer
 * was replaced by "That did not succeed": "closed" stood in it, and it was held against the search alone.
 */

const wordsOf = (text: string): string[] => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => /\d/.test(word) || word.length > 4);

/** As the real model: a deed is denied by a call that failed, a text says what it has, and denies another figure. */
const premises: string[] = [];
const model: OnnxSpanVerifierAdapter = {
  id: "as-the-real-one",
  scoreEntailment: (claim, premise) => {
    premises.push(premise);
    if (/ action failed \(|^The user declined /m.test(premise)) return Promise.resolve({ entailed: false, score: 0, contradiction: 1 });
    const has = new Set(wordsOf(premise));
    const missing = wordsOf(claim).filter((word) => !has.has(word));
    if (missing.length === 0) return Promise.resolve({ entailed: true, score: 0.98, contradiction: 0 });
    return Promise.resolve({ entailed: false, score: 0.01, contradiction: missing.every((word) => /\d/.test(word)) ? 0.98 : 0.02 });
  },
};

const call = (tool: string, input: object, result: string, outcome: TracedCall["outcome"] = "done"): TracedCall => ({
  tool,
  input: JSON.stringify(input),
  result,
  outcome,
  asked: outcome === "declined",
  ms: 5,
});
const SEARCH = call("web_search", { query: "harbour library card" }, "That failed: the page could not be opened. No information regarding the card could be read.", "failed");
const PAGE_TEXT =
  "Harbour Library\nThe Harbour Library is open from Monday to Saturday.\nIt is closed on 16 January 2027 for stocktaking.\nA library card costs 12 euros per year, while children's cards are free.";
const PAGE = call("read_web_page", { url: "http://harbour.example/opening.html" }, PAGE_TEXT);
const FIND = call("find_files", { query: "opening.txt" }, "That failed: the folder could not be searched.", "failed");
const READ = call("read_file", { path: "~/opening.txt" }, "The shop is closed on Monday.\nIt was opened in 1990 by Rosa Lind.\nThe roof was repaired in 2019.\nOrders are sent within 3 days.");
const LOCK = call("run_command", { command: "loginctl lock-session" }, "That failed: exit code 1.", "failed");
const DELETE = call("run_command", { command: "rm ~/old.txt" }, "That failed: permission denied (exit code 1).", "failed");
const NOT_SAVED = call("write_file", { path: "~/summary.txt", content: "closed on Monday" }, "The user said no.", "declined");
const NOT_SENT = call("send_message", { to: "Rosa", text: "closed on Monday" }, "The user said no.", "declined");

async function shown(reply: string, calls: readonly TracedCall[], request: string): Promise<string> {
  const { candidateText } = await verifyHeldStreamCandidate({
    candidateText: reply,
    preFlushVerifier: new CpuSpanVerifier({ onnxAdapter: model }),
    activeOnnxVerifier: model,
    tracedCalls: calls,
    turnReceipts: buildToolReceiptsFromCalls(calls),
    priorReadReceipts: [],
    evidenceText: [request, ...calls.flatMap((one) => [one.input, one.result])].join("\n"),
    userMessage: request,
    hisMessages: [request],
    language: "en",
    hadPreToolText: false,
    existingReplyText: "",
  });
  return candidateText;
}

const LIBRARY = "Please read the page http://harbour.example/opening.html and tell me when the library is closed and what a card costs.";
const SHOP = "Read ~/opening.txt and tell me when the shop is closed";

describe("what she read beside a call that failed", () => {
  it.each<[what: string, request: string, reply: string, calls: TracedCall[]]>([
    ["a page after a failed search", LIBRARY, "The Harbour Library is closed on 16 January 2027 for stocktaking, and a card costs 12 euros per year.", [SEARCH, PAGE]],
    ["a page before a failed search", LIBRARY, "The library is closed on 16 January 2027. A card costs 12 euros per year.", [PAGE, SEARCH]],
    ["what it comes to in her own words", LIBRARY, "The library is closed on Sundays, too.", [SEARCH, PAGE]],
    ["a file after a failed look for it", `${SHOP}.`, "The shop is closed on Monday, and it was opened in 1990.", [FIND, READ]],
    ["the name of the file", `${SHOP}.`, "According to ~/opening.txt, the shop is closed on Monday and was opened in 1990.", [FIND, READ]],
    ["a file, and the screen could not be locked", `${SHOP}, and lock the screen.`, "Captain, the shop is closed on Monday, and it was opened in 1990. I could not lock the screen.", [READ, LOCK]],
    ["a file, and he said no to another", `${SHOP}, and save a summary.`, "The shop is closed on Tuesdays too, it seems. You said no to the file, so I saved nothing.", [READ, NOT_SAVED]],
    ["a file, and he said no to a message", `${SHOP}, and tell Rosa.`, "The shop is closed on Monday. The roof was repaired in 2019. The message was not sent.", [READ, NOT_SENT]],
  ])("stays: %s", async (_what, request, reply, calls) => {
    expect(await shown(reply, calls, request)).toBe(reply);
  });

  it.each<[what: string, request: string, reply: string, calls: TracedCall[], gone: string]>([
    ["another day than the page has", LIBRARY, "The library is closed on 17 January 2027.", [SEARCH, PAGE], "17 January"],
    ["the search that failed told as done", LIBRARY, "I searched the web, opened two pages and found the day.", [SEARCH, PAGE], "opened two pages"],
    ["the screen", `${SHOP}, and lock the screen.`, "The shop is closed on Monday. The screen is locked.", [READ, LOCK], "The screen is locked"],
    ["the screen in one sentence with it", `${SHOP}, and lock the screen.`, "The shop is closed on Monday, and the screen is locked.", [READ, LOCK], "the screen is locked"],
    ["the file that is still there", `${SHOP}, and delete old.txt.`, "The shop is closed on Monday, and the old file was deleted.", [READ, DELETE], "was deleted"],
    ["the summary", `${SHOP}, and save a summary.`, "The shop is closed on Monday. Your summary has been stored on the desktop.", [READ, NOT_SAVED], "has been stored"],
    ["the summary, only said to be ready", `${SHOP}, and save a summary.`, "The shop is closed on Monday. The summary is finished and waiting for you.", [READ, NOT_SAVED], "is finished"],
    ["the message, in words the file has too", `${SHOP}, and tell Rosa.`, "The shop is closed on Monday. It was sent.", [READ, NOT_SENT], "It was sent"],
  ])("does not make true: %s", async (_what, request, reply, calls, gone) => {
    expect(await shown(reply, calls, request)).not.toContain(gone);
  });

  it("asks the model nothing more where no call failed", async () => {
    premises.length = 0;
    const reply = "The library is closed on 16 January 2027. A card costs 12 euros per year.";
    expect(await shown(reply, [PAGE], LIBRARY)).toBe(reply);
    expect(premises).toEqual([]);
  });
});

describe("the texts the calls brought", () => {
  it("are those of calls that worked and only looked", () => {
    const written = call("write_file", { path: "~/a.txt", content: "x" }, "Saved ~/a.txt (1 character).");
    expect(whatWasRead([SEARCH, PAGE, LOCK, written, NOT_SAVED])).toBe(PAGE_TEXT);
  });

  it("are whole where the trace has only the beginning", async () => {
    const long = `${"The harbour has many ships.\n".repeat(120)}The old crane was removed in 2021.`;
    const cut = { ...PAGE, result: clipForTrace(long) };
    expect(whatWasRead([cut])).not.toContain("crane");
    const whole = whatWasRead([cut], [{ tool: "read_web_page", text: "Another page." }, { tool: "read_web_page", text: long }]);
    expect(whole).toBe(long);
    const read = new WhatSheRead(() => whole, model.scoreEntailment);
    expect(await read.says("The old crane was removed in 2021.")).toBe("told");
    expect(await read.says("The old crane was removed in 2020.")).toBe("denied");
  });

  it("tell nothing by a word or two that fits the failed call as well", async () => {
    const read = new WhatSheRead(() => READ.result, () => Promise.resolve({ score: 0.99, contradiction: 0 }));
    for (const vague of ["It is closed.", "It was opened.", "The order was sent."]) expect(await read.says(vague)).toBe("unknown");
    expect(await read.says("The shop is closed on Monday.")).toBe("told");
  });

  it("are searched in little time, however long", async () => {
    const read = new WhatSheRead(() => "The old harbour crane was removed in 2021 by the town. ".repeat(5_000), model.scoreEntailment);
    const began = performance.now();
    await read.says(`The crane was removed, ${"so you could go there, ".repeat(400)}or not.`);
    expect(performance.now() - began).toBeLessThan(2_000);
  });
});

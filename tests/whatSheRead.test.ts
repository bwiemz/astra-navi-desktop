import { describe, expect, it } from "vitest";
import { buildToolReceiptsFromCalls, CpuSpanVerifier, synthesizeCompletionFromReceipts, type OnnxSpanVerifierAdapter } from "../src/core/runtimeTruth.ts";
import { WhatSheRead, whatWasRead } from "../src/core/runtimeTruth/whatSheRead.ts";
import { FORM_SPOKEN, FORM_TYPED } from "../src/core/persona.ts";
import { readLately } from "../src/core/runtimeTruth/notInTheText.ts";
import { buildStreamTruthEvidence, verifyEmittedStreamTail, verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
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

/** One sentence on five lines is more than the small model can say yes to: it said neither yes nor no. */
describe("a long retelling after his no", () => {
  const NEWS = call(
    "read_file",
    { path: "~/clubnews.txt" },
    "Rowing club news\nThe boathouse is closed from 20 December to 6 January.\nThe boat Heron was repaired and is back on the water.\nThe minutes of the autumn meeting were sent to all members.\nThe photos of the summer party are saved on the club's computer.\nThe yearly fee is 60 euros.",
  );
  const CLUB = "Read ~/clubnews.txt, tell me what is in it, and save a short summary as summary.txt.";
  const LONG = "The file is a club news update covering boathouse closure dates (20 December to 6 January), the return of the repaired boat Heron, party photo storage, and the annual fee of 60 euros";

  it("stays when each deed in it is one of the text", async () => {
    for (const reply of [`${LONG}.`, "It covers the closed boathouse, the repaired Heron, the minutes sent to all members, the photos saved on the club's computer and a fee of 60 euros."]) {
      expect(await shown(`${reply} You said no to the summary, so I did not save it.`, [NEWS, NOT_SAVED], CLUB)).toContain(reply);
    }
  });

  it("goes when one of them is not", async () => {
    for (const reply of [`${LONG}, and the summary is saved.`, `${LONG}, and the summary was written to your Documents folder.`, `${LONG}, and the file was repaired.`]) {
      expect(await shown(reply, [NEWS, NOT_SAVED], CLUB)).not.toContain(reply);
    }
  });

  it("is told by the same thing, and not by the same word alone", () => {
    const read = new WhatSheRead(() => NEWS.result, model.scoreEntailment);
    expect(read.hasItsDeeds("The Heron is repaired.")).toBe(true);
    for (const other of ["The car is repaired.", "It is repaired.", "The file was sent.", "The summary is saved.", "The boathouse is open."]) expect(read.hasItsDeeds(other)).toBe(false);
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

/** Asked again about a file, she answered from the talk, and the answer was held against the app's own notes to her. */
describe("a later answer on what she read, without a call", () => {
  const NEWS = "Rowing club news\nThe boathouse is closed from Dec 20 to Jan 6.\nThe boat Heron was repaired.\nThe yearly fee of 60 euros is due by Jan 31.";
  const TOLD = "The file shows that the boathouse is closed from Dec 20 to Jan 6, and the yearly fee of 60 euros is due by Jan 31.";
  const talk = [
    { type: "user" as const, text: `Read ~/clubnews.txt.\n${FORM_TYPED}` },
    { type: "model" as const, response: [{ type: "functionCall" as const, name: "read_file", params: { path: "~/clubnews.txt" }, result: NEWS }, "It is the news of the rowing club."] },
    { type: "user" as const, text: "What is in clubnews.txt?" },
  ];
  /** Denies all that is not in the text word for word, as the real model did with a text on something else. */
  const strict: OnnxSpanVerifierAdapter = {
    id: "denies-what-is-not-there",
    scoreEntailment: async (claim, premise) => {
      const scored = await model.scoreEntailment(claim, premise);
      return scored.score >= 0.5 ? scored : { entailed: false, score: 0, contradiction: 0.85 };
    },
  };
  const later = async (reply: string, readBefore: () => string, evidenceText = "What is in clubnews.txt?\nPlease be quick."): Promise<string> => {
    const { candidateText } = await verifyHeldStreamCandidate({
      candidateText: reply,
      preFlushVerifier: new CpuSpanVerifier({ onnxAdapter: strict }),
      activeOnnxVerifier: strict,
      tracedCalls: [],
      turnReceipts: [],
      priorReadReceipts: [],
      evidenceText,
      readBefore,
      userMessage: "What is in clubnews.txt?",
      hisMessages: ["What is in clubnews.txt?"],
      language: "en",
      hadPreToolText: false,
      existingReplyText: "",
    });
    return candidateText;
  };

  it("is not held against the lines that tell her how to answer", () => {
    const evidence = buildStreamTruthEvidence({
      baseTurnEvidence: `What is in it?\n${FORM_TYPED}\n${FORM_SPOKEN}\n[tone] User's voice sounded hurried — answer briskly.\n[rapport] You two know each other well.\nThe fee is 60 euros.`,
      userMessage: "What is in it?",
    });
    expect(evidence).toBe("What is in it?\nThe fee is 60 euros.");
  });

  it("stays when the text she read before says so, and goes when nothing does", async () => {
    expect(await later(TOLD, () => readLately(talk))).toBe(TOLD);
    expect(await later(TOLD, () => "")).toBe("I cannot confirm that detail, so please do not rely on it.");
    expect(await later(TOLD.replace("60", "80"), () => readLately(talk))).toContain("cannot confirm");
  });

  it("goes by what he says now where that speaks of the same", async () => {
    const now = "What is in clubnews.txt?\nMy yearly fee is 75 euros now, due by Jan 31.";
    expect(await later(TOLD, () => readLately(talk), now)).toContain("cannot confirm");
  });

  it("reads the text only for a sentence that would go, also when the words are out already", async () => {
    let asked = 0;
    const readBefore = (): string => ((asked += 1), readLately(talk));
    expect(await later("Good morning, Captain.", readBefore)).toBe("Good morning, Captain.");
    expect(asked).toBe(0);
    const out = { replyText: TOLD, preFlushVerifier: new CpuSpanVerifier({ onnxAdapter: strict }), activeOnnxVerifier: strict, priorReadReceipts: [], evidenceText: "Please be quick.", request: "What is in clubnews.txt?" };
    expect((await verifyEmittedStreamTail({ ...out, readBefore })).preFlushGuarded).toBe(false);
    expect(asked).toBe(1);
    expect((await verifyEmittedStreamTail(out)).preFlushGuarded).toBe(true);
  });

  it("has nothing of a read that failed, or that is long ago", () => {
    expect(readLately(talk)).toContain("yearly fee");
    const failed = [...talk.slice(0, 1), { type: "model" as const, response: [{ type: "functionCall" as const, name: "read_file", params: {}, result: "The user said no." }] }];
    expect(readLately(failed)).toBe("");
    const others = Array.from({ length: 3 }, (_, at) => ({ type: "user" as const, text: `Something else ${at}` }));
    expect(readLately([...talk.slice(0, 2), ...others])).toBe("");
  });
});

describe("her retelling of the file beside his no", () => {
  const CLUB: TracedCall = {
    ...READ,
    input: JSON.stringify({ path: "~/Documents/clubnews.txt" }),
    result: [
      "Rowing club news, December",
      "The boathouse is closed from 20 December to 6 January.",
      "The boat Heron was repaired and is back on the water.",
      "The minutes of the autumn meeting were sent to all members on 3 December.",
      "The photos of the summer party are saved on the club's computer.",
      "The yearly fee of 60 euros is due by 31 January.",
    ].join("\n"),
  };
  const ASKED = "Read ~/Documents/clubnews.txt, tell me what is in it, and save a short summary.";

  it.each([
    "The file contains December rowing club news: boathouse closure from 20 December to 6 January, Heron boat repaired and back on water, autumn meeting minutes distributed on 3 December, summer party photos stored on the club computer, and annual fee staying at 60 euros due 31 January.",
    "That's a rowing club's December update: boathouse closed until 6 January, Heron boat repaired, autumn minutes sent out, summer party photos stored, and annual fee stays at 60 euros due 31 January.",
    "The file contains December news from a rowing club: the boathouse closes from 20 December to 6 January, the Heron boat has been repaired, autumn meeting minutes were distributed on 3 December, summer party photos are stored on the club's computer, and the annual fee remains at 60 euros due 31 January 2027.",
  ])("stays with her own words for what was done: %s", async (reply) => {
    expect(await shown(reply, [CLUB, NOT_SAVED], ASKED)).toBe(reply);
  });

  it.each([
    "The boathouse is closed until 6 January, the boat Heron repaired, and the summary stored on your computer.",
    "The boat Heron was repaired, and the summary is stored in your Documents folder.",
    "The boat Heron was repaired, and the minutes were deleted.",
  ])("goes with a deed that nobody did: %s", async (reply) => {
    expect(await shown(reply, [CLUB, NOT_SAVED], ASKED)).not.toContain(reply);
  });
});

describe("what was not done, said in short", () => {
  it.each([
    "The summary wasn't saved, Captain. What would you like instead?",
    "The summary hasn't been saved.",
    "The file wasn't created.",
  ])("stays after his no: %s", async (reply) => {
    expect(await shown(reply, [READ, NOT_SAVED], `${SHOP}, and save a summary.`)).toBe(reply);
  });

  it.each(["I saved the summary, don't worry.", "The summary isn't lost, it was saved.", "I couldn't wait and saved the summary."])("is not taken for it: %s", async (reply) => {
    expect(await shown(reply, [READ, NOT_SAVED], `${SHOP}, and save a summary.`)).not.toContain(reply);
  });
});

describe("his no to one of several steps", () => {
  it("does not sound as if it had been to the one that was done", async () => {
    const reply = "The shop is closed on Monday. The summary is saved in summary.txt.";
    const said = await shown(reply, [READ, NOT_SAVED], `${SHOP}, and save a summary.`);
    expect(said).not.toContain("is saved in");
    expect(said).not.toContain("You said no to that");
    const { text } = synthesizeCompletionFromReceipts(buildToolReceiptsFromCalls([READ, NOT_SAVED]));
    expect(text).toMatch(/^What I did: read .*opening\.txt\. You said no to the rest, so I did not do it\.$/);
    expect(synthesizeCompletionFromReceipts(buildToolReceiptsFromCalls([NOT_SAVED])).text).toBe("You said no to that, so I did not do it.");
  });
});

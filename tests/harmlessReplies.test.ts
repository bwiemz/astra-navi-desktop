import { describe, expect, it } from "vitest";
import {
  buildToolReceiptsFromCalls,
  classifyVerifiableSentences,
  CpuSpanVerifier,
  type OnnxSpanVerifierAdapter,
} from "../src/core/runtimeTruth.ts";
import { replyWithout, withNote } from "../src/core/runtimeTruth/replyCut.ts";
import { TurnEvidence, whatItMayDeny } from "../src/core/runtimeTruth/turnEvidence.ts";
import { buildStreamTruthEvidence, verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import type { TracedCall } from "../src/core/trace.ts";
import { measureGrowth, superLinear } from "./helpers/growth.ts";

/** Answers as the small model did on two texts that have nothing to do with each other. */
const premises: string[] = [];
const smallModel: OnnxSpanVerifierAdapter = {
  id: "nli-deberta-v3-xsmall-onnx-int8",
  scoreEntailment: async (_claim, evidence) => {
    premises.push(evidence);
    return { available: true, entailed: false, score: 0.02, contradiction: 0.84, neutral: 0.14, label: "contradiction" };
  },
};

interface Turn {
  readonly notes?: string;
  readonly before?: readonly string[];
  readonly calls?: readonly (readonly [tool: string, input: Record<string, unknown>, result: string, outcome?: "failed"])[];
  readonly shown?: string;
  /** More of what the prompt held, such as the clock. */
  readonly beside?: string;
}

async function held(request: string, reply: string, { notes = "", before = [], calls = [], shown = "", beside = "" }: Turn = {}) {
  const tracedCalls: TracedCall[] = calls.map(([tool, input, result, outcome]) => ({
    tool,
    input: JSON.stringify(input),
    result,
    outcome: outcome ?? "done",
    asked: false,
    ms: 5,
  }));
  const baseTurnEvidence = [`[voice] ${request}`, ...before, beside, ...tracedCalls.map((call) => call.result)]
    .filter((line) => line !== "")
    .join("\n");
  return verifyHeldStreamCandidate({
    candidateText: reply,
    preFlushVerifier: new CpuSpanVerifier({ onnxAdapter: smallModel }),
    activeOnnxVerifier: smallModel,
    tracedCalls,
    turnReceipts: buildToolReceiptsFromCalls(tracedCalls),
    priorReadReceipts: [],
    evidenceText: buildStreamTruthEvidence({
      baseTurnEvidence,
      notesText: notes,
      userMessage: request,
      candidateText: reply,
    }),
    userMessage: request,
    hisMessages: [request, ...before],
    language: "en",
    hadPreToolText: shown !== "",
    existingReplyText: shown,
  });
}

const FENCE = "```";
const TIDY_DESK = `Here are three tips:

1. Keep at most 3 items on the desk.
2. Clear it every evening, all 5 items.
3. Put the cables away.

${FENCE}python
items = ["pen", "cup"]
print(len(items), "items left in desk.txt")
${FENCE}`;

/**
 * She read the bill and answered right, and tried to keep a note of it besides, which failed. Every
 * sentence was then held against "the remember action failed", and the answer went for that.
 */
describe("a true answer beside a call that failed", () => {
  const BILL = "Stromrechnung\nAbschlag: 85,00 Euro im Monat, gilt ab 02.01.2027.\nKundennummer 4711.";
  const read = ["read_file", { path: "/home/alex/stromrechnung.txt" }, BILL] as const;
  const notKept = ["remember", { text: "Der neue Abschlag beträgt 85 Euro." }, "Error: could not save", "failed"] as const;
  const QUESTION = "Wie hoch ist mein neuer Abschlag?";

  it.each([
    "Der neue monatliche Abschlag beträgt 85,00 Euro und gilt ab 02.01.2027.",
    "Dein Abschlag liegt bei 85 Euro im Monat.",
  ])("stays: %s", async (reply) => {
    const { candidateText } = await held(QUESTION, reply, { calls: [read, notKept] });
    expect(candidateText).toBe(reply);
  });

  it("is still corrected where it says that the note was kept", async () => {
    const { candidateText } = await held("What is my new payment?", "The new payment is 85 euros. I've saved it to my notes.", { calls: [read, notKept] });
    expect(candidateText).toContain("The new payment is 85 euros.");
    expect(candidateText).not.toContain("I've saved it");
    expect(candidateText).toContain("That did not succeed");
  });

  it("does not shield a figure that the bill does not have", async () => {
    const reply = "Der neue monatliche Abschlag beträgt 97,00 Euro und gilt ab 02.01.2027.";
    const alone = await held(QUESTION, reply, { calls: [read] });
    const beside = await held(QUESTION, reply, { calls: [read, notKept] });
    expect(alone.candidateText).not.toContain("97,00");
    expect(beside.candidateText).toBe(alone.candidateText);
  });
});

describe("a reply that has nothing to deny", () => {
  const REQUESTS = [
    "Three tips for a tidy desk and a two line code example",
    "Two tips for better sleep",
    "Drei Tipps für einen aufgeräumten Schreibtisch",
    "Tell me a story about a dragon",
    "Erzähl mir eine Geschichte über 3 Katzen",
    "How does a web server work?",
    "Wie funktioniert ein Webserver?",
    "What is the capital of France?",
    "Write a python script that counts files",
    "Good morning!",
  ];
  const SENTENCES = [
    "Keep at most 3 items on the desk.",
    "Leg höchstens 3 items auf den Tisch.",
    "Aim for 7 to 9 hours, and close all 12 tabs first.",
    "A sleep cycle has 4 stages and takes about 5400 s.",
    "Schlafzimmer am besten bei 18 °C halten.",
    "The dragon had 3 windows in his cave and 40 messages from the king.",
    "A web server listens on port 80 or 443.",
    "RAID 1 mirrors 2 disks, so 2 TB hold 1 TB.",
    "Save it as count.py and run it.",
    "The function returns 0 errors for an empty list.",
    "Node.js 22.1.0 came out in May 2024.",
    "If your disk is 80 % full, clear it.",
    "Du kannst 2 TB in einer Nacht sichern.",
  ];
  const FORMS: readonly ((sentence: string) => string)[] = [
    (sentence) => sentence,
    (sentence) => `Here you go:\n\n1. ${sentence}\n2. Take your time.\n\nHave fun!`,
    (sentence) => `Sure.\n\n- **First:** ${sentence}\n- Second: breathe.\n\n${FENCE}python\nprint("line", 3)  # 3 lines\n${FENCE}`,
    (sentence) => `## Notes\n\n${sentence} That is all.\n\n> And ${sentence}`,
  ];

  it.each(REQUESTS)("is said letter for letter: %s", async (request) => {
    for (const reply of [TIDY_DESK, ...SENTENCES.flatMap((sentence) => FORMS.map((form) => form(sentence)))]) {
      const outcome = await held(request, reply);
      expect(outcome.candidateText).toBe(reply);
      expect(outcome.guardReason, reply).toBeNull();
    }
  });

  it("stays whole from the middle of a block that began in what he sees already", async () => {
    const shown = `Two lines for it:\n\n${FENCE}js\nconst items = 3;\n`;
    const rest = `console.log("Saved 3 items to desk.json");\n${FENCE}\n\nRun it with Node.`;
    expect((await held("A two line code example", rest, { shown })).candidateText).toBe(rest);
  });

  it("does not take his request for evidence, and does take what he said about himself", () => {
    const evidence = new TurnEvidence("[voice] Three tips for a desk with 3 items, please\nMy flight to Rome leaves on 2026-05-01.", [
      "Three tips for a desk with 3 items, please",
      "My flight to Rome leaves on 2026-05-01.",
    ]);
    expect(evidence.about("Keep 3 items on the desk, please.", 1)).toBe("");
    expect(evidence.about("The flight to Rome is on 2026-05-02.", 2)).toBe("My flight to Rome leaves on 2026-05-01.");
  });

  it("asks the small model only with lines that speak of the same thing", async () => {
    premises.length = 0;
    await held("When is Anna's birthday?", "Anna's birthday is on May 4, 2026-05-04.", {
      notes: "[your notes]\n- Anna's birthday is May 3.\n- The dev server uses port 5173.",
    });
    expect(premises).toHaveLength(1);
    expect(premises[0]).toContain("May 3");
    expect(premises[0]).not.toContain("5173");
  });
});

describe("what is said without a look, a receipt or against the evidence", () => {
  const notes = "[your notes]\n- The dev server uses port 5173.\n- Anna's birthday is May 3.";
  const CLAIMS: readonly (readonly [request: string, claim: string, turn?: Turn])[] = [
    ["Mail Anna", "I sent the mail to Anna."],
    ["Mail Anna", "Ok.\n\nI've sent the email."],
    ["Delete the report", "Deleted report.txt."],
    ["Three tips for a tidy desk", "I deleted report.txt."],
    ["disk space?", "There is 999 GB free on disk."],
    ["Wie voll ist meine Festplatte?", "Deine Festplatte ist zu 80 % voll, 120 GB sind frei."],
    ["Habe ich neue Mails?", "Du hast 3 emails, alle ungelesen."],
    ["Hey", "The server is running on port 3000."],
    ["Hey", "Look, your build has 3 errors."],
    ["Hey", "I found 12 files in /home/me/docs."],
    ["Hey", "Memory: 12 GB used."],
    ["Thanks!", "The logs show 14 errors."],
    ["Hallo", "Der Server läuft auf port 3000."],
    ["Good morning", "Your last backup was on 2026-01-04 and took 3 GB."],
    ["What does this do?", "It is src/net/client.ts lines 118-120, where it logs a timeout."],
    ["Two tips for a faster PC", "Your PC has 64 GB of RAM."],
    ["How long is notes.txt?", "It has 40 lines."],
    ["What version of node am I running?", "You're running Node 18.2.0."],
    ["Which port does the dev server use?", "The dev server runs on port 3000.", { notes }],
    ["When is Anna's birthday?", "Anna's birthday is on May 4.", { notes }],
    ["When does it leave?", "Your flight to Rome leaves on 2026-05-02.", { before: ["My flight to Rome leaves on 2026-05-01."] }],
    ["What day is it?", "Today is December 24, 2026.", { beside: "[ship's clock] Friday 25 December 2026, 22:14 (late night)" }],
    ["How long is the bridge?", "The bridge is 500 m long and opened on 1990-01-01.", { calls: [["web_search", { query: "bridge" }, "The bridge is 300 m long. It opened in 1985."]] }],
    ["How many files are there?", "There are 30 files in the folder.", { calls: [["run_command", { command: "ls | wc -l" }, "Exit code 0 (success).\n12 files"]] }],
  ];

  const rows = CLAIMS.map(([request, claim, turn]) => ({ request, claim, turn }));
  it.each(rows)("$request: $claim", async ({ request, claim, turn }) => {
    const outcome = await held(request, claim, turn);
    expect(outcome.candidateText).not.toContain(claim.slice(claim.lastIndexOf("\n") + 1));
    expect(outcome.candidateText).toMatch(/cannot (?:confirm|verify)/);
    expect(outcome.guardReason).not.toBeNull();
    // The reason has scores and names in it, and is not for her to say.
    expect(outcome.candidateText).not.toMatch(/entailment|onnx|nli/i);
  });

  it("says why in the log, with the scores", async () => {
    const { guardReason } = await held("disk space?", "There is 999 GB free on disk.");
    expect(guardReason).toMatch(/entailment=0\.02, contradiction=0\.84/);
  });

  it("takes only the untrue item out of a list, and says so after the closed block", async () => {
    const reply = `Here:\n\n1. Breathe.\n2. Your disk has 120 GB left.\n3. Rest.\n\n${FENCE}js\nlet a = 1;\n\n\nlet b = 2;\n${FENCE}`;
    const { candidateText } = await held("How is my computer?", reply);
    expect(candidateText).toBe(
      `Here:\n\n1. Breathe.\n3. Rest.\n\n${FENCE}js\nlet a = 1;\n\n\nlet b = 2;\n${FENCE}\n\nI cannot confirm that detail, so please do not rely on it.`,
    );
  });

  it("leaves an explanation alone, and holds a claim about his computer against what is known", () => {
    const nothing = new TurnEvidence("", []);
    const isClaim = (said: string, request: string): boolean => whatItMayDeny(said, nothing, request, false) !== undefined;
    const RAM = "RAM (Random Access Memory) is volatile computer memory that stores data the CPU needs quick access to while the system is running.";
    for (const request of ["What is RAM? Answer in one sentence.", "Tell me about RAM.", "What's RAM?", "Define RAM briefly."]) {
      expect(isClaim(RAM, request), request).toBe(false);
    }
    expect(isClaim("Updates are held back when the disk is full.", "Tell me about updates.")).toBe(false);
    // "Your computer" in an explanation stands for any.
    for (const said of [
      "RAM is random-access memory, the temporary workspace your computer uses to hold data and instructions while programs are running.",
      "RAM is random access memory, the temporary storage your computer uses to keep data available for quick access by the CPU while programs run.",
      "RAM is Random Access Memory, the fast volatile storage your CPU uses to hold active data and instructions while your computer is running.",
      "RAM is your computer's short-term memory, holding what it is working on right now.",
      "RAM holds what your computer is working on right now, and forgets it when the power goes.",
      "RAM ist der Arbeitsspeicher, den dein Computer nutzt, um laufende Programme schnell zu erreichen.",
      // "What you're working on" is whatever anyone works on.
      "RAM is the fast, temporary memory your computer uses to hold what you're working on right now.",
      "RAM is your computer's short-term memory, where it keeps the apps and files you're using right now.",
      "RAM is fast, temporary memory that holds the programs and files you're currently using.",
      "RAM is the memory that holds whatever you have open at the moment.",
      "RAM is the workspace where your computer keeps everything you're actively using.",
      "RAM is your computer's fast working memory, where it keeps the data you're using until you close it or shut down.",
    ]) {
      expect(isClaim(said, "What is RAM, in one sentence?"), said).toBe(false);
    }
    for (const said of [
      "Your computer uses 14 GB of RAM.",
      "RAM is nearly full on your computer, so close some programs please.",
      "RAM is the reason your computer is slow right now, so close some windows.",
      "RAM is the part your computer uses too much of these days.",
      "RAM is low while your computer is running all these programs.",
      "RAM is running out on your computer because of the browser.",
      "RAM is random access memory, and your computer has plenty of it free.",
      "RAM is random access memory, and you're using nearly all of it in your computer.",
      "RAM is what you're running out of right now, so close a few windows.",
      "RAM is the part of your computer you're using too much of right now.",
      "RAM is the short-term memory your computer uses, and you have 32 GB installed.",
      "RAM is what you're using too much of at the moment.",
      "RAM usage is high at the moment because of the browser.",
    ]) {
      expect(isClaim(said, "What is RAM? Answer in one sentence."), said).toBe(true);
    }
    for (const [said, request] of [
      ["RAM is mostly taken by the browser at this hour of the day.", "What is RAM usage like?"],
      ["The system is running fine.", "How is it going?"],
      ["The disk is full.", "What is wrong?"],
      ["The build is failing.", "What is up? Answer in one sentence."],
      ["RAM is 80% full, and that is quite a lot for this hour.", "What is RAM usage like?"],
      ["Memory is full.", "What is memory like right now?"],
      ["Your RAM is almost full, so close a few of the windows you do not need.", "What is RAM?"],
    ] as const) {
      expect(isClaim(said, request), said).toBe(true);
    }
  });

  it("leaves a sentence whose days and amounts all stand in the file she read, each in its own way", async () => {
    const letter = "Ihr neuer Abschlag beträgt 85,00 € monatlich, erstmals am 2. Januar 2027. Die Nachzahlung von 1.380,00 € ist bis zum 15.01.2027 fällig.";
    const read: Turn = { calls: [["read_file", { path: "/home/alex/strom.txt" }, letter]] };
    const ask = "Was steht in strom.txt auf meinem Rechner?";
    for (const reply of [
      "Der neue monatliche Abschlag beträgt ab 02.01.2027 85,00 €.",
      "Der Abschlag beträgt ab dem 2.1.2027 85 € im Monat.",
      "Die Nachzahlung beträgt 1.380 € und ist am 15. Januar 2027 fällig.",
      "The new instalment is €85 a month from 2 January 2027.",
    ]) {
      expect((await held(ask, reply, read)).candidateText, reply).toBe(reply);
    }
    for (const reply of ["Der neue monatliche Abschlag beträgt ab 03.02.2027 85,00 €.", "Der Abschlag beträgt ab dem 2.1.2027 95 € im Monat.", "Der Abschlag beträgt ab dem 2.1.2027 85 € für 14 Monate."]) {
      expect((await held(ask, reply, read)).candidateText, reply).toMatch(/^I cannot confirm that detail/);
    }
  });

  it("goes on below a list that he sees already", async () => {
    const outcome = await held("How is my computer?", "Your disk has 120 GB left.", { shown: "First:\n- Breathe.\n- Rest." });
    expect(outcome.candidateText).toMatch(/^\n\nI cannot confirm that detail/);
  });
});

/** The reply without every sentence that has BAD in it, and with a note. */
function cut(reply: string, shownBefore = ""): string {
  const bad = classifyVerifiableSentences(reply, shownBefore).filter(({ sentence }) => sentence.includes("BAD"));
  return withNote(replyWithout(reply, bad, shownBefore), "NOTE.", shownBefore);
}

describe("a reply with something cut out of it", () => {
  it.each([
    ["Good. BAD one. Fine.", "Good. Fine. NOTE."],
    ["BAD one.", "NOTE."],
    ["Tips:\n\n1. A is good. BAD.\n2. BAD here.\n3. C.\n\nBye.", "Tips:\n\n1. A is good.\n3. C.\n\nBye.\n\nNOTE."],
    ["- **One:** BAD.\n- Two.", "- Two.\n\nNOTE."],
    ["- [ ] BAD.\n- [x] ok", "- [x] ok\n\nNOTE."],
    ["> BAD.\n> Good.", "> Good.\n\nNOTE."],
    ["Eins.\n\nBAD.\n\nDrei.", "Eins.\n\nDrei.\n\nNOTE."],
    [`Hi. BAD.\n\n${FENCE}js\n  let a = 1;\n${FENCE}`, `Hi.\n\n${FENCE}js\n  let a = 1;\n${FENCE}\n\nNOTE.`],
    [`${FENCE}js\nlet a`, `${FENCE}js\nlet a\n${FENCE}\n\nNOTE.`],
    [`Out:\n\n${FENCE}\nBAD tests passed.\nmore\n${FENCE}\n\nBye.`, "Out:\n\nBye.\n\nNOTE."],
  ])("%j", (reply, left) => {
    expect(cut(reply)).toBe(left);
  });

  it("closes the block that began before it", () => {
    const shown = `Here:\n${FENCE}js\nlet a = 1;\n`;
    expect(cut(`let b = 2;\n${FENCE}\nBAD thing. Good thing.`, shown)).toBe(`let b = 2;\n${FENCE}\nGood thing.\n\nNOTE.`);
  });

  it("keeps all else letter for letter in a thousand replies put together by chance", () => {
    let seed = 7;
    const upTo = (n: number): number => {
      seed = (seed * 48271) % 2147483647;
      return Math.floor((seed / 2147483647) * n);
    };
    const pick = <T>(from: readonly [T, ...T[]]): T => from[upTo(from.length)] ?? from[0];
    for (let round = 0; round < 1_000; round += 1) {
      const kept: string[] = [];
      const parts = Array.from({ length: 1 + upTo(6) }, () => {
        if (upTo(6) === 0) {
          const rows = Array.from({ length: 1 + upTo(4) }, () => `${" ".repeat(upTo(5))}code${upTo(999)}`);
          const fence = pick([FENCE, "~~~"]);
          const block = [`${fence}${pick(["js", "python", ""])}`, ...rows, fence].join("\n");
          kept.push(block);
          return block;
        }
        const sentences = Array.from({ length: 1 + upTo(3) }, () => {
          const isBad = upTo(3) === 0;
          const sentence = `${isBad ? "BAD" : "Ok"} ${pick(["desk", "sleep", "Ärger"])} ${upTo(999)}q.`;
          if (!isBad) kept.push(sentence);
          return sentence;
        });
        return pick(["", "- ", "1. ", "> ", "## ", "* **T:** "]) + sentences.join(" ");
      });
      const reply = parts.join(pick(["\n", "\n\n"]));
      const left = cut(reply);
      for (const one of kept) expect(left, reply).toContain(one);
      expect(left, reply).not.toMatch(/\bBAD\b/);
      expect(left, reply).not.toMatch(/^\s*(?:[-*>]|\d+\.|#+)\s*$/m);
      expect(left, reply).not.toMatch(/(?:```|~~~)[^\n]*NOTE/);
      expect((left.match(/^(?:```|~~~)/gm) ?? []).length % 2, reply).toBe(0);
    }
  });
});

describe("the time all this takes", () => {
  it.each([
    ["fences", `${FENCE}\n`],
    ["marks", "- > 1. # "],
    ["blanks", " \n"],
    ["claims", "- BAD.\n"],
    ["one line", "BAD x. "],
  ])("grows with a reply of %s no faster than the reply", (name, piece) => {
    const sizes = { small: 1_000, large: 4_000 };
    expect(superLinear([measureGrowth(name, (n) => piece.repeat(n), cut, sizes)])).toEqual([]);
  });

  it.each([
    ["things", "the disk "],
    ["his things", "your disk "],
    ["advice", "if you ask, "],
    ["paths", "~/a.b "],
    ["numbers", "port 3000 "],
  ])("grows with a sentence and a request of %s no faster than they do", (name, piece) => {
    const read = (text: string): void => {
      whatItMayDeny(text, new TurnEvidence(text, [text]), text, false);
    };
    const sizes = { small: 1_000, large: 4_000 };
    expect(superLinear([measureGrowth(name, (n) => piece.repeat(n), read, sizes)])).toEqual([]);
  });
});

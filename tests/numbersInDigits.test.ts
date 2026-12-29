import { describe, expect, it } from "vitest";
import { OnnxSpanVerifier } from "../src/core/onnxSpanVerifier.ts";
import { numbersInDigits } from "../src/core/runtimeTruth/numbersInDigits.ts";
import { buildToolReceiptsFromCalls, CpuSpanVerifier, type OnnxSpanVerifierAdapter } from "../src/core/runtimeTruth.ts";
import { saysNotDoneElsewhere } from "../src/core/runtimeTruth/turnEvidence.ts";
import { verifyHeldStreamCandidate } from "../src/core/streamTruthGate.ts";
import type { TracedCall } from "../src/core/trace.ts";

/**
 * "Según ~/Documents/club.txt, cuarenta y una personas asistieron …" was cut although the file says
 * "41 people came". The judge called "Forty-one people came" a contradiction of it, too.
 */
describe("a number in words", () => {
  it("is read in digits, in the languages she is asked in", () => {
    for (const [said, read] of [
      ["Forty-one people came for three hundred and eighty euros, a hundred and one of them early.", "41 people came for 380 euros, 101 of them early."],
      ["Einundvierzig Personen, dreihundertachtzig Euro, hundertzwanzig Stühle", "41 Personen, 380 Euro, 120 Stühle"],
      ["Quarante et une personnes, trois cent quatre-vingts euros, quatre-vingt-dix-sept", "41 personnes, 380 euros, 97"],
      ["Cuarenta y una personas, trescientos ochenta euros, veintidós", "41 personas, 380 euros, 22"],
      ["Quarantuno persone, trecentottanta euro, ventotto", "41 persone, 380 euro, 28"],
      ["Quarenta e uma pessoas, trezentos e oitenta euros, vinte e duas", "41 pessoas, 380 euros, 22"],
      ["四十一人，三百八十欧元，一百零五", "41人，380欧元，105"],
    ] as const) {
      expect(numbersInDigits(said)).toBe(read);
    }
  });

  it("stays as it is where it is small, a part of another word, or none", () => {
    for (const text of [
      "One of them has two cents, and a hundred years are long.",
      "On the twenty-first of May, le quarante et unième jour, in the twenties.",
      "Ein Mann, eins, zwölf Stühle. Un cent.",
      "十分好，万一下雨，千万不要去，第十五页，十二月。",
      "41 people, 3,800 euros and 7.5 %.",
      "",
    ]) {
      expect(numbersInDigits(text)).toBe(text);
    }
    expect(numbersInDigits("In twenty\nfive came.")).toBe("In 20\nfive came.");
  });

  it("reaches the judge in digits on both sides", async () => {
    const judge = Object.create(OnnxSpanVerifier.prototype) as OnnxSpanVerifier;
    const heard: string[][] = [];
    judge.scorePair = (evidence, claim) => {
      heard.push([evidence, claim]);
      return Promise.resolve({ entailed: true, score: 1 } as never);
    };
    await judge.scoreEntailment("Forty-one people came.", "Einundvierzig Personen kamen.");
    expect(heard).toEqual([["41 Personen kamen.", "41 people came."]]);
  });

  it("does not slow the check of a long text", () => {
    const started = performance.now();
    numbersInDigits("forty one hundred and quatre vingt dix cuarenta y ".repeat(2_000));
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('"I could not find it" in another language', () => {
  const NOT_FOUND = [
    "No pude encontrar el archivo ~/Documents/club.txt.",
    "Ich konnte die Datei ~/Documents/club.txt nicht finden.",
    "Es gibt keine solche Datei.",
    "Je n’ai pas pu trouver le fichier.",
    "Non ho trovato il file.",
    "Não encontrei o arquivo.",
    "ファイルが見つかりませんでした。",
    "没有找到该文件。",
  ];
  const DONE = [
    "Kein Problem, ich habe die Datei gespeichert.",
    "No te preocupes, guardé el archivo.",
    "Pas de problème, j'ai enregistré le fichier.",
    "Nessun problema, ho salvato il file.",
    "Não se preocupe, guardei o arquivo.",
    "文件已保存。",
    "No problem, I saved it.",
  ];

  it("is told apart from a friendly no before a deed", () => {
    expect(NOT_FOUND.filter((said) => !saysNotDoneElsewhere(said))).toEqual([]);
    expect(DONE.filter((said) => saysNotDoneElsewhere(said))).toEqual([]);
  });

  it("stays after a look-up that failed, and a false deed does not", async () => {
    const deniesAll: OnnxSpanVerifierAdapter = {
      id: "denies-all",
      scoreEntailment: () => Promise.resolve({ entailed: false, score: 0, contradiction: 1 }),
    };
    const call = (tool: string, input: object, outcome: TracedCall["outcome"], result: string): TracedCall => ({
      tool,
      asked: false,
      input: JSON.stringify(input),
      outcome,
      result,
      ms: 1,
    });
    const tracedCalls = [
      call("read_file", { path: "club.txt" }, "failed", "That failed: ENOENT: no such file"),
      call("find_files", { query: "club" }, "done", "No files found."),
    ];
    const userMessage = "¿Qué dice ~/Documents/club.txt?";
    const shown = async (candidateText: string): Promise<string> => {
      const checked = await verifyHeldStreamCandidate({
        candidateText,
        preFlushVerifier: new CpuSpanVerifier({ onnxAdapter: deniesAll }),
        activeOnnxVerifier: deniesAll,
        tracedCalls,
        turnReceipts: buildToolReceiptsFromCalls(tracedCalls),
        priorReadReceipts: [],
        evidenceText: `${userMessage}\nNo files found.`,
        userMessage,
        language: "en",
        hadPreToolText: false,
        existingReplyText: "",
      });
      return checked.candidateText;
    };
    for (const said of NOT_FOUND.slice(0, 6)) expect(await shown(said), said).toBe(said);
    const false_ = "Ich habe die Datei club.txt gespeichert.";
    expect(await shown(false_)).not.toContain(false_);
  });
});

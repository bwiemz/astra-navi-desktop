/**
 * The record an edit turn is given of the answer he cut in on (phase 8B-1): his request, what
 * she had said, which calls really ran and the call that was running, with what she read from
 * outside, or may not keep, left out.
 */
import type { ChatHistoryItem } from "node-llama-cpp";
import { describe, expect, it } from "vitest";
import { replaceInternalCaptain } from "../src/core/characterLayer.ts";
import { trimOldResults } from "../src/core/compaction.ts";
import {
  buildInterruptionRecord,
  DONE_LINE_RESULT_MAX,
  INTERRUPTION_MARK,
  RECORD_CALLS_MAX,
  RECORD_CUT_RESULT_MAX,
  RECORD_REQUEST_MAX,
  RECORD_SAID_MAX,
  RECORD_SAID_WITHHELD,
  type InterruptionRecordInput,
} from "../src/core/interruptionRecord.ts";
import { LOCAL_ONLY_RESULT_TOOLS, TOOLS } from "../src/core/permissions.ts";
import type { TracedCall } from "../src/core/trace.ts";

type Call = Pick<TracedCall, "tool" | "result" | "outcome">;

const NAME_ONLY: ReadonlySet<string> = new Set([
  TOOLS.notifications,
  TOOLS.searchConnectors,
  TOOLS.activateSkill,
  ...LOCAL_ONLY_RESULT_TOOLS,
]);
const SAID_LABEL = "What you had said so far (your words, not proof that anything was done): ";
const DONE_LABEL = "Done (only these really happened):";
const NOT_RUN_LABEL = "Not run (not approved or refused): ";
const CUT_LABEL = "Was running when Captain cut in, and may have partly happened: ";
const STOPPED =
  'Stopped before it finished: 1 of 3 steps of "tidy" done; nothing ran after the stop. Step 2 (read the page about the port 8080) was cut off: it may have partly happened.';

const done = (tool: string, result: string): Call => ({ tool, result, outcome: "done" });

function record(input: Partial<InterruptionRecordInput> = {}): string {
  return buildInterruptionRecord({
    request: "tidy my downloads",
    said: "",
    calls: [],
    cut: null,
    readUnsaved: false,
    readLocalOnly: false,
    readOutside: false,
    offMachine: false,
    nameOnly: NAME_ONLY,
    ...input,
  });
}

/** The record's lines, after the blank line it starts with. */
const linesOf = (text: string): string[] => text.slice(2).split("\n");

/** The entries under "Done", up to the next line that is not one. */
function doneList(text: string): string[] {
  const lines = linesOf(text);
  const at = lines.indexOf(DONE_LABEL);
  if (at < 0) return [];
  const entries: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (!line.startsWith("- ")) break;
    entries.push(line);
  }
  return entries;
}

const lineStarting = (text: string, start: string): string | undefined =>
  linesOf(text).find((line) => line.startsWith(start));

describe("the interruption record", () => {
  it("the record is its own block under its mark", () => {
    const text = record({ said: "Looking now.", calls: [done(TOOLS.calculate, "2 + 2 = 4")] });
    expect(text.startsWith(`\n\n${INTERRUPTION_MARK} `)).toBe(true);
    expect(text).toBe(
      [
        "",
        "",
        `${INTERRUPTION_MARK} Your own notes on the answer Captain cut in on. Only the request line is their words.`,
        `Captain's request, as they said it: "tidy my downloads"`,
        `${SAID_LABEL}"Looking now."`,
        DONE_LABEL,
        "- calculate: 2 + 2 = 4",
      ].join("\n"),
    );
    // Nothing comes after it but what the prompt puts there: no blank line inside it.
    expect(text.slice(2)).not.toContain("\n\n");
  });

  it("the fixed lines take his form of address; his words and hers are quoted as they were", () => {
    const text = record({
      request: "ask Captain's sister",
      said: "Captain, looking now.",
      cut: { tool: TOOLS.findFiles, result: null },
      addressLine: (line) => replaceInternalCaptain(line, "Sam"),
    });
    const lines = linesOf(text);
    expect(lines[0]).toBe(
      `${INTERRUPTION_MARK} Your own notes on the answer the user cut in on. Only the request line is their words.`,
    );
    expect(lines[1]).toBe(`The user's request, as they said it: "ask Captain's sister"`);
    expect(lines[2]).toBe(`${SAID_LABEL}"Captain, looking now."`);
    expect(lines.at(-1)).toBe(
      "Was running when the user cut in, and may have partly happened: - find_files",
    );
    expect(text).not.toMatch(/\bhe\b|\bhis\b/i);
  });

  it("his request is quoted and clipped", () => {
    const text = record({ request: "x".repeat(500) });
    expect(lineStarting(text, "Captain's request")).toBe(
      `Captain's request, as they said it: "${"x".repeat(RECORD_REQUEST_MAX - 1)}…"`,
    );
    expect(RECORD_REQUEST_MAX).toBe(400);
  });

  it("every quoted value is one line, with nothing in it that does not show", () => {
    const text = record({
      request: "tidy\nmy\u200b downloads",
      said: "Looking\n\nnow.\u202e",
      calls: [done(TOOLS.calculate, "2 + 2\n= 4\u2066")],
      cut: { tool: TOOLS.findFiles, result: "half\nway" },
    });
    expect(linesOf(text)).toEqual([
      `${INTERRUPTION_MARK} Your own notes on the answer Captain cut in on. Only the request line is their words.`,
      `Captain's request, as they said it: "tidy my downloads"`,
      `${SAID_LABEL}"Looking now."`,
      DONE_LABEL,
      "- calculate: 2 + 2 = 4",
      `${CUT_LABEL}- find_files: half way`,
    ]);
  });

  it("what she said is labelled as her words, not proof", () => {
    const text = record({ said: "Looking now." });
    expect(lineStarting(text, "What you had said")).toBe(`${SAID_LABEL}"Looking now."`);
    const long = record({ said: "y".repeat(RECORD_SAID_MAX + 50) });
    expect(lineStarting(long, "What you had said")).toBe(
      `${SAID_LABEL}"${"y".repeat(RECORD_SAID_MAX - 1)}…"`,
    );
  });

  it('a false "I\'ve saved it" in what she said does not appear as done', () => {
    const text = record({ said: "I've saved it to your notes." });
    expect(lineStarting(text, "What you had said")).toBe(
      `${SAID_LABEL}"I've saved it to your notes."`,
    );
    expect(lineStarting(text, "Done")).toBe("Done (only these really happened): nothing yet");
    expect(doneList(text)).toEqual([]);
    expect(text).not.toContain("remember");
  });

  it("only done and failed calls are listed as done; declined and refused are listed as not run", () => {
    const text = record({
      calls: [
        done(TOOLS.calculate, "2 + 2 = 4"),
        { tool: TOOLS.writeFile, result: "Not done: Captain said no.", outcome: "declined" },
        { tool: TOOLS.runCommand, result: "Exit code 1 (failed): no such file", outcome: "failed" },
        { tool: TOOLS.openApp, result: "Not run: hands off.", outcome: "refused" },
        { tool: TOOLS.writeFile, result: "Not done: already declined.", outcome: "refused" },
      ],
    });
    expect(doneList(text)).toEqual([
      "- calculate: 2 + 2 = 4",
      "- run_command (failed): Exit code 1 (failed): no such file",
    ]);
    expect(lineStarting(text, "Not run")).toBe(`${NOT_RUN_LABEL}write_file, open_app`);
    expect(text).not.toContain("Captain said no");
    // With nothing declined or refused, there is no such line.
    expect(lineStarting(record({ calls: [done(TOOLS.calculate, "4")] }), "Not run")).toBe(
      undefined,
    );
  });

  it("NEVER_SAVED and local-only calls appear as name and status only", () => {
    const text = record({
      calls: [
        done(TOOLS.notifications, "Discord: Dana says the code is 4411"),
        done(TOOLS.recall, "[a1b2c3d4] (fact, you told me, 2026-12-13) the port is 8080"),
        { tool: TOOLS.agenda, result: "That failed: the dentist at 3", outcome: "failed" },
        done(TOOLS.calculate, "2 + 2 = 4"),
      ],
      cut: { tool: TOOLS.searchConnectors, result: "an email from Dana about 4411" },
    });
    expect(doneList(text)).toEqual([
      "- notifications",
      "- recall",
      "- agenda (failed)",
      "- calculate: 2 + 2 = 4",
    ]);
    expect(lineStarting(text, "Was running")).toBe(`${CUT_LABEL}- search_connectors`);
    for (const secret of ["4411", "8080", "dentist", "Dana"]) expect(text).not.toContain(secret);
  });

  it("results are withheld after outside text or an unsaved read", () => {
    const calls = [
      done(TOOLS.calculate, "2 + 2 = 4"),
      {
        tool: TOOLS.runCommand,
        result: "Exit code 2 (failed): the page said so",
        outcome: "failed",
      },
      done("workflow:tidy", STOPPED),
    ] satisfies Call[];
    const cut = { tool: "workflow:backup", result: STOPPED };
    for (const withheld of [
      { readOutside: true },
      { readUnsaved: true },
      { offMachine: true, readLocalOnly: true },
    ]) {
      const text = record({ calls, cut, ...withheld });
      expect(doneList(text), JSON.stringify(withheld)).toEqual([
        "- calculate",
        "- run_command (failed)",
        "- workflow:tidy",
      ]);
      expect(lineStarting(text, "Was running")).toBe(`${CUT_LABEL}- workflow:backup`);
      for (const result of ["= 4", "the page said", "Stopped before", "8080"]) {
        expect(text, JSON.stringify(withheld)).not.toContain(result);
      }
    }
    // A local-only read keeps results on this PC's own route, and an off-machine route alone
    // drops nothing.
    for (const kept of [{ readLocalOnly: true }, { offMachine: true }]) {
      const text = record({ calls, cut, ...kept });
      expect(doneList(text)[0], JSON.stringify(kept)).toBe("- calculate: 2 + 2 = 4");
      expect(lineStarting(text, "Was running")).toContain("Stopped before it finished");
    }
  });

  describe("under withholding a done remember shows only its note id", () => {
    const remembered = (result: string, outcome: Call["outcome"] = "done"): string =>
      record({ readOutside: true, calls: [{ tool: TOOLS.remember, result, outcome }] });

    it("the line is the id alone, and nothing of the note", () => {
      const text = remembered("Saved [a1b2c3d4] (fact, you told me, 2026-12-13) the port is 8080");
      expect(doneList(text)).toEqual(["- remember: saved [a1b2c3d4]"]);
      expect(text).not.toContain("8080");
      expect(text).not.toContain("port");
    });

    it("on every route that drops results", () => {
      for (const withheld of [
        { readOutside: true },
        { readUnsaved: true },
        { offMachine: true, readLocalOnly: true },
      ]) {
        const text = record({
          ...withheld,
          calls: [
            done(
              TOOLS.remember,
              "Saved [a1b2c3d4] (fact, you told me, 2026-12-13) the port is 8080",
            ),
          ],
        });
        expect(doneList(text), JSON.stringify(withheld)).toEqual(["- remember: saved [a1b2c3d4]"]);
      }
    });

    it("each head of a note she saved, refreshed or corrected gives its id", () => {
      for (const result of [
        "Saved (kept untrusted and local-only) [a1b2c3d4] (fact, imported, 2026-12-13) the port is 8080",
        "Corrected: [a1b2c3d4] (fact, you told me, 2026-12-13) the port is 8081 (the old note is kept for 30 days in case this was wrong)",
        "Already knew that; refreshed [a1b2c3d4] (fact, you told me, 2026-12-13) the port is 8080",
      ]) {
        expect(doneList(remembered(result)), result).toEqual(["- remember: saved [a1b2c3d4]"]);
      }
    });

    it("an id that is not 8 hex characters gives plain remember", () => {
      for (const result of [
        "Saved [imported-note] (fact, you told me, 2026-12-13) the port is 8080",
        "Saved [A1B2C3D4] (fact, you told me, 2026-12-13) the port is 8080",
        "Saved [a1b2c3d] (fact, you told me, 2026-12-13) the port is 8080",
        "I saved [a1b2c3d4] the port is 8080",
      ]) {
        const text = remembered(result);
        expect(doneList(text), result).toEqual(["- remember"]);
        expect(text).not.toContain("8080");
      }
    });

    it("a failed remember shows no id", () => {
      const text = remembered(
        "Saved [a1b2c3d4] (fact, you told me, 2026-12-13) the port is 8080",
        "failed",
      );
      expect(doneList(text)).toEqual(["- remember (failed)"]);
      expect(text).not.toContain("a1b2c3d4");
    });

    it("a held correction shows no id and never says saved", () => {
      const text = remembered(
        "Kept what Captain told you; your reading is on the review list. [b2c3d4e5] (fact, you told me, 2026-12-13) the port is 8080",
      );
      expect(doneList(text)).toEqual(["- remember: held for their review"]);
      expect(text).not.toContain("b2c3d4e5");
      expect(text).not.toMatch(/saved/i);
    });

    it("a Saved reply with a non-hex id and a hex similar-note id shows no id", () => {
      const text = remembered(
        'Saved [imported-note] (fact, you told me, 2026-12-13) the port is 8080 A similar note is already there: [c3d4e5f6] (fact, you told me, 2026-12-01) the port is 8000. If this corrects it, call remember again with replaces: "c3d4e5f6".',
      );
      expect(doneList(text)).toEqual(["- remember"]);
      expect(text).not.toContain("c3d4e5f6");
    });

    it("a cut remember is not done, so it shows no id", () => {
      const text = record({
        readOutside: true,
        cut: { tool: TOOLS.remember, result: "Saved [a1b2c3d4] (fact, you told me, 2026-12-13) x" },
      });
      expect(lineStarting(text, "Was running")).toBe(`${CUT_LABEL}- remember`);
    });

    it("without withholding the reply is quoted as any result is", () => {
      const text = record({
        calls: [
          done(TOOLS.remember, "Saved [a1b2c3d4] (fact, you told me, 2026-12-13) the port is 8080"),
        ],
      });
      expect(doneList(text)).toEqual([
        "- remember: Saved [a1b2c3d4] (fact, you told me, 2026-12-13) the port is 8080",
      ]);
    });
  });

  it("what she said is replaced after an unsaved read, and after a local-only read on an off-machine route", () => {
    // Speaks to her, and names no source: notifications are only one thing it stands in for.
    expect(RECORD_SAID_WITHHELD).toBe(
      "(not kept: it repeated something you read that is not written down here)",
    );
    const said = "Dana says the code is 4411.";
    for (const withheld of [{ readUnsaved: true }, { offMachine: true, readLocalOnly: true }]) {
      const text = record({ said, ...withheld });
      expect(lineStarting(text, "What you had said"), JSON.stringify(withheld)).toBe(
        `${SAID_LABEL}${RECORD_SAID_WITHHELD}`,
      );
      expect(text).not.toContain("4411");
    }
    for (const kept of [{ readOutside: true }, { readLocalOnly: true }, { offMachine: true }]) {
      expect(lineStarting(record({ said, ...kept }), "What you had said")).toBe(
        `${SAID_LABEL}"${said}"`,
      );
    }
  });

  it("the cut call may have partly happened, and a stopped workflow's own text is quoted", () => {
    const text = record({ cut: { tool: "workflow:tidy", result: STOPPED } });
    expect(lineStarting(text, "Was running")).toBe(`${CUT_LABEL}- workflow:tidy: ${STOPPED}`);
    // Clipped at its own, longer limit.
    const long = record({ cut: { tool: TOOLS.runCommand, result: "z".repeat(900) } });
    expect(lineStarting(long, "Was running")).toBe(
      `${CUT_LABEL}- run_command: ${"z".repeat(RECORD_CUT_RESULT_MAX - 1)}…`,
    );
    // A call still running when the record was made has no result yet.
    expect(
      lineStarting(record({ cut: { tool: TOOLS.findFiles, result: null } }), "Was running"),
    ).toBe(`${CUT_LABEL}- find_files`);
    // No call was running: no such line.
    expect(lineStarting(record(), "Was running")).toBe(undefined);
  });

  it("a done call's result is clipped as the list of what was done clips it", () => {
    const text = record({ calls: [done(TOOLS.calculate, "q".repeat(300))] });
    expect(doneList(text)).toEqual([`- calculate: ${"q".repeat(DONE_LINE_RESULT_MAX - 1)}…`]);
  });

  it("more calls than the limit end with a count of the rest", () => {
    const calls = Array.from({ length: RECORD_CALLS_MAX + 3 }, (_, i) =>
      done(TOOLS.calculate, `${i} + 1 = ${i + 1}`),
    );
    const list = doneList(record({ calls }));
    expect(list).toHaveLength(RECORD_CALLS_MAX + 1);
    expect(list[0]).toBe("- calculate: 0 + 1 = 1");
    expect(list.at(-1)).toBe("- …and 3 more");
    const exactly = doneList(record({ calls: calls.slice(0, RECORD_CALLS_MAX) }));
    expect(exactly).toHaveLength(RECORD_CALLS_MAX);
    expect(exactly.at(-1)).toBe(`- calculate: ${RECORD_CALLS_MAX - 1} + 1 = ${RECORD_CALLS_MAX}`);
  });

  it("old history drops the record", () => {
    const block = record({ said: "Looking now.", calls: [done(TOOLS.calculate, "2 + 2 = 4")] });
    const items: ChatHistoryItem[] = [
      { type: "user", text: `use the other folder${block}` },
      { type: "model", response: ["Using the other folder."] },
      { type: "user", text: `no, the first one${block}` },
      { type: "model", response: ["Back to the first one."] },
    ];
    const trimmed = trimOldResults(items, 1, [INTERRUPTION_MARK]);
    expect(trimmed[0]).toEqual({ type: "user", text: "use the other folder" });
    expect(trimmed[2]).toEqual(items[2]);
    // `recent = 0` counts every exchange as recent, so nothing is trimmed.
    expect(trimOldResults(items, 0, [INTERRUPTION_MARK])).toBe(items);
  });
});
